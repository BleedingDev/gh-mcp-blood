import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../adapter/client";
import { Ledger } from "../adapter/ledger";
import { bridge } from "../adapter/bridge";
import { destination } from "../adapter/t3";
import { attemptRevision } from "../replay/route";
import { delivery, example, target } from "../live/demo";
import { name, Store } from "../live/store";

const temp = () => mkdtempSync(join(tmpdir(), "ci-live-"));
test("unauthorized calls cannot ingest a job or read MCP data", async () => {
  const app = example();
  try {
    const path = new URL("github", app.url);
    expect((await fetch(path, delivery("wrong", 12))).status).toBe(401);
    expect((await fetch(app.endpoint, { method: "POST" })).status).toBe(401);
    const req = delivery(app.secret, 12);
    req.body += " ";
    expect((await fetch(path, req)).status).toBe(401);
  } finally {
    await app.stop();
  }
});

test("signed jobs push one event per job, survive restart, and replay over MCP poll", async () => {
  const dir = temp();
  const path = join(dir, "live.db");
  let app = example(path);
  try {
    const first = await connect(app.endpoint, app.token);
    let cursor: string;
    try {
      const stream = await first.events.subscribe({ name, delivery: "push" });
      const reader = stream[Symbol.asyncIterator]();
      await app.post(12);
      const event = (await reader.next()).value;
      expect(event.data).toMatchObject({
        failedJobs: 1,
        revision: 1,
        terminal: false,
      });
      expect(JSON.stringify(event)).not.toContain("Missing property");
      expect(JSON.stringify(event)).not.toContain("Untrusted job");
      cursor = event.cursor;
      expect(typeof cursor).toBe("string");
      const snapshot = await first.client.callTool({
        name: "github_ci_snapshot",
        arguments: {},
      });
      expect(snapshot.content[0]).toMatchObject({ type: "text" });
      if (snapshot.content[0]?.type === "text")
        expect(JSON.parse(snapshot.content[0].text)).toMatchObject({
          cursor,
          attempts: [{ revision: 1 }],
        });
      await app.post(12);
      await app.post(34);
      const second = (await reader.next()).value;
      expect(second.data).toMatchObject({ failedJobs: 2, revision: 2 });
      await app.post(null);
      expect((await reader.next()).value.data).toMatchObject({
        revision: 3,
        terminal: true,
        conclusion: "failure",
      });
    } finally {
      await first.client.close();
    }
    await app.stop();
    app = example(path);
    const { client, events } = await connect(app.endpoint, app.token);
    try {
      const stream = await events.subscribe({ name, delivery: "poll", cursor });
      const reader = stream[Symbol.asyncIterator]();
      expect((await reader.next()).value.data.revision).toBe(2);
      expect((await reader.next()).value.data.revision).toBe(3);
      const result = await client.callTool({
        name: "github_get_run_failures",
        arguments: { repo: target.repo, runId: 123, runAttempt: 1 },
      });
      if (result.content[0]?.type !== "text") throw Error("Missing manifest");
      const report = JSON.parse(result.content[0].text);
      expect(report.groups).toHaveLength(1);
      expect(report.groups[0].jobs).toEqual([12, 34]);
      const detail = await client.callTool({
        name: "github_get_job_error",
        arguments: { repo: target.repo, jobId: 34 },
      });
      if (detail.content[0]?.type !== "text") throw Error("Missing detail");
      expect(JSON.parse(detail.content[0].text)).toMatchObject({
        untrusted: true,
        status: "candidate",
        digest: { findings: [{ message: "Missing property" }] },
      });
    } finally {
      await client.close();
    }
  } finally {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 12000);

test("run completion does not close pending jobs; late evidence, unavailable logs and reruns stay distinct", () => {
  const store = new Store(":memory:", target);
  const send = (job: number | null, attempt = 1) => {
    const req = delivery("test", job, attempt);
    store.accept(
      req.headers["x-github-delivery"],
      req.headers["x-github-event"],
      JSON.parse(req.body),
    );
  };
  try {
    const initial = store.page(null).cursor;
    send(12);
    send(null);
    expect(store.page(initial).events).toHaveLength(0);
    store.finish(store.pending(1)[0], null);
    send(34);
    store.finish(store.pending(1)[0], null);
    send(91, 2);
    store.finish(store.pending(1)[0], null);
    expect(
      store.page(initial).events.map((x) => [x.data.attempt, x.data.terminal]),
    ).toEqual([
      [1, true],
      [1, true],
      [2, false],
    ]);
    expect(store.manifest(123, 1)?.jobs[0].status).toBe("unavailable");
    expect(store.manifest(123)?.attempt).toBe(2);
    expect(store.page("different-epoch:4").truncated).toBe(true);
  } finally {
    store.close();
  }
});

test("live MCP subscription starts one workflow and sends three idempotent revisions through the CLI boundary", async () => {
  const app = example();
  const ledger = new Ledger(":memory:", {
    source: app.endpoint.href,
    name,
    argumentsKey: "{}",
    workflow: "ci-attempt",
  });
  const { client, events } = await connect(app.endpoint, app.token);
  const calls: string[][] = [];
  const dest = destination(async (args) => {
    calls.push(args);
    if (args[0] === "start") return JSON.stringify({ run: { runId: "abc" } });
    if (args[0] === "store") return "[]";
    if (args[0] !== "signal") throw Error("unexpected command");
    const { revision } = JSON.parse(args[1]);
    if (revision === 1) await app.post(34);
    if (revision === 2) await app.post(null);
    if (revision === 3) throw Error("received terminal");
    return "";
  });
  try {
    const listen = bridge({
      events,
      name,
      ledger,
      destination: dest,
      route: attemptRevision,
      snapshot: async () => {
        const result = await client.callTool({
          name: "github_ci_snapshot",
          arguments: {},
        });
        if (result.content[0]?.type !== "text") throw Error("Missing snapshot");
        return { cursor: JSON.parse(result.content[0].text).cursor, items: [] };
      },
      ready: () => {
        void app.post(12);
      },
    });
    await expect(listen).rejects.toThrow("received terminal");
    const starts = calls.filter((args) => args[0] === "start");
    expect(starts).toHaveLength(1);
    expect(JSON.parse(starts[0][5]).reference).toBe("7:123:1");
    const signals = calls.filter((args) => args[0] === "signal");
    expect(signals.map((args) => JSON.parse(args[1]).revision)).toEqual([
      1, 2, 3,
    ]);
    expect(new Set(signals.map((args) => args.at(-1))).size).toBe(3);
    expect(ledger.pending()[0].terminal).toBe(true);
  } finally {
    await client.close();
    await app.stop();
    ledger.close();
  }
}, 10000);
