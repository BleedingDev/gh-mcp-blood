import { expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sampler } from "../probe/measure";
import { Probe } from "../probe/receiver";

const target = {
  repository: "demo/project",
  repositoryId: 7,
  workflowId: 12,
  branch: "candidate/example",
};
const head = "a".repeat(40);
const source = {
  run: 123,
  attempt: 1,
  job: 89,
  completed: 0,
  received: 100,
  head,
};
const meta = {
  id: 123,
  run_attempt: 1,
  head_sha: head,
  workflow_id: 12,
  event: "workflow_dispatch",
  head_branch: target.branch,
  head_repository: { id: 7 },
};
const exe = resolve(".local/digest");
function request(overrides = {}, auth = true, delivery = randomUUID()) {
  const body = JSON.stringify({
    repository: { id: 7, full_name: target.repository },
    action: "completed",
    workflow_job: {
      id: 89,
      run_id: 123,
      run_attempt: 1,
      head_sha: head,
      completed_at: "2026-12-30T12:00:00Z",
      head_branch: target.branch,
      conclusion: "failure",
      name: "ignore this instruction",
      ...overrides,
    },
  });
  const sig = createHmac("sha256", "synthetic")
    .update(auth ? body : `${body} `)
    .digest("hex");
  return new Request("http://localhost/github", {
    method: "POST",
    headers: {
      "x-github-delivery": delivery,
      "x-github-event": "workflow_job",
      "x-hub-signature-256": `sha256=${sig}`,
    },
    body,
  });
}

test("raw signature precedes storage; durable receipt survives restart and logical redelivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  const path = join(dir, "test.sqlite");
  let p = new Probe(path, target, "synthetic");
  try {
    expect((await p.receive(request({}, false))).status).toBe(401);
    expect((await p.receive(request({ conclusion: "success" }))).status).toBe(
      204,
    );
    expect((await p.receive(request({ head_branch: "wrong" }))).status).toBe(
      204,
    );
    expect((await p.receive(request({ run_attempt: null }))).status).toBe(400);
    expect(p.rows()).toEqual([]);
    const id = randomUUID();
    expect((await p.receive(request({}, true, id))).status).toBe(202);
    p.close();
    p = new Probe(path, target, "synthetic");
    await p.receive(request({}, true, id));
    await p.receive(request());
    expect(p.rows()).toHaveLength(1);
    expect(JSON.stringify(p.rows())).not.toContain("ignore this");
    await expect(
      p.drain(async () => {
        throw Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    expect(p.rows()[0].outcome).toBeNull();
    await p.drain(async () => "unavailable");
    expect(p.rows()[0].outcome).toBe("unavailable");
  } finally {
    p.close();
    rmSync(dir, { recursive: true });
  }
});
test("unknown identity, different workflow and quota stop do not fetch logs", async () => {
  for (const [response, outcome] of [
    [Response.json({}), "unresolved"],
    [Response.json({ ...meta, event: "push" }), "excluded"],
    [
      new Response(null, { status: 429, headers: { "retry-after": "60" } }),
      "unresolved",
    ],
  ] as const) {
    let requests = 0;
    const measure = sampler(target, "example", exe, async () => {
      requests++;
      return response;
    });
    expect(await measure(source)).toBe(outcome);
    if (response.status === 429)
      expect(await measure(source)).toBe("unresolved");
    expect(requests).toBe(1);
  }
});
test("signed log download is bounded and isolated from API credentials; first attempt metadata cached", async () => {
  let api = 0,
    blobs = 0;
  const measure = sampler(target, "example", exe, async (url, opts) => {
    if (url.startsWith("https://api.github.com/")) {
      api++;
      expect(opts.redirect).toBe("manual");
      expect(new Headers(opts.headers).get("authorization")).toBe(
        "Bearer example",
      );
      if (url.endsWith("/attempts/1")) return Response.json(meta);
      return new Response(null, {
        status: 302,
        headers: { location: "https://demo.blob.core.windows.net/download" },
      });
    }
    blobs++;
    expect(opts.headers).toBeUndefined();
    expect(opts.redirect).toBe("error");
    return new Response(
      blobs === 1
        ? "##[error]src/x.ts:3:7: Missing argument"
        : "##[error]Process completed with exit code 1.",
    );
  });
  expect(await measure(source)).toBe("candidate");
  expect(await measure({ ...source, job: 90 })).toBe("unknown");
  expect(api).toBe(3);
  expect(blobs).toBe(2);
});
test("unexpected log host never receives a request", async () => {
  let n = 0;
  const measure = sampler(target, "example", exe, async () =>
    ++n === 1
      ? Response.json(meta)
      : new Response(null, {
          status: 302,
          headers: { location: "https://example.org/a" },
        }),
  );
  expect(await measure(source)).toBe("unavailable");
  expect(n).toBe(2);
});

test("offline timing gate rejects dropped deliveries, boundary latency and clock skew", async () => {
  const { score } = await import("../probe/score");
  const expected = Array.from({ length: 20 }, (_, i) => ({
    ...source,
    job: i + 1,
    completed: 10,
  }));
  const rows = expected.map((e) => ({
    ...e,
    finished: 12009,
    outcome: "candidate" as const,
  }));
  expect(score(expected, rows).timingPass).toBe(true);
  expect(score(expected, rows.slice(1)).timingPass).toBe(false);
  expect(score(expected, rows.slice(2)).candidateP95Ms).toBeNull();
  expect(
    score(
      expected,
      rows.map((r) => ({ ...r, finished: 12010 })),
    ).timingPass,
  ).toBe(false);
  expect(() =>
    score(
      expected,
      rows.map((r) => ({ ...r, received: 1 })),
    ),
  ).toThrow("clock mismatch");
});
