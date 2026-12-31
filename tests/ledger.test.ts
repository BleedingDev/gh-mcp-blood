import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Destination, Ledger, type Occurrence } from "../adapter/ledger";
import { attemptRevision as route } from "../replay/route";

const sub = {
  source: "a",
  name: "github.ci.attempt_changed",
  argumentsKey: "{}",
  workflow: "triage",
};
const event = (
  revision: number,
  attempt = 1,
  terminal = false,
): Occurrence => ({
  eventId: `${attempt}.${revision}`,
  name: sub.name,
  timestamp: "2026-12-31T00:00:00Z",
  data: { repositoryId: "123", runId: "456", revision, attempt, terminal },
});
const batch = (cursor: string, ...events: Occurrence[]) => ({
  cursor,
  events,
  truncated: false,
});
function memory() {
  const l = new Ledger(":memory:", sub);
  l.snapshot(null, "base", []);
  return l;
}

test("lost start and signal replies, sleep, and terminal replay do not duplicate work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const path = join(dir, "test.sqlite");
  let l = new Ledger(path, sub);
  const starts = new Set<string>(),
    signals = new Set<string>();
  let ack: number | null = null,
    firstStart = true,
    firstSignal = true;
  const dest: Destination = {
    async start(_, key) {
      starts.add(key);
      if (firstStart) {
        firstStart = false;
        throw Error("lost start reply");
      }
      return "run";
    },
    async signal(request) {
      signals.add(request.signalId);
      if (firstSignal) {
        firstSignal = false;
        throw Error("lost signal reply");
      }
    },
    async applied() {
      return ack;
    },
  };
  try {
    l.snapshot(null, "0", []);
    l.ingest("0", batch("a", event(1)), route);
    await expect(l.dispatch(dest)).rejects.toThrow("lost start");
    l.close();
    l = new Ledger(path, sub);
    await expect(l.dispatch(dest)).rejects.toThrow("lost signal");
    l.close();
    l = new Ledger(path, sub);
    await l.dispatch(dest);
    expect(l.pending()).toHaveLength(1);
    expect(signals.size).toBe(1);
    ack = 1;
    await l.dispatch(dest);
    expect(l.pending()).toEqual([]);
    l.ingest("a", batch("b", event(3, 1, true), event(2), event(1)), route);
    await l.dispatch(dest);
    expect(starts.size).toBe(1);
    expect(signals.size).toBe(2);
    ack = 3;
    await l.dispatch(dest);
    l.ingest("b", batch("c", event(3, 1, true)), route);
    expect(l.pending()).toEqual([]);
    expect(() => l.ingest("c", batch("d", event(4)), route)).toThrow(
      "post-terminal",
    );
    expect(l.checkpoint().cursor).toBe("c");
  } finally {
    l.close();
    rmSync(dir, { recursive: true });
  }
});
test("poll page is atomic; reused event IDs and racing connections fail closed", () => {
  const l = memory();
  const bad = { ...event(2), data: { runId: "invalid" } };
  expect(() => l.ingest("base", batch("1", event(1), bad), route)).toThrow();
  expect(l.checkpoint().cursor).toBe("base");
  expect(l.pending()).toEqual([]);
  l.ingest("base", batch("1", event(1)), route);
  expect(l.pending()).toHaveLength(1);
  expect(() => l.ingest("base", batch("2"), route)).toThrow("stale");
  expect(() =>
    l.ingest("1", batch("2", { ...event(2), eventId: "1.1" }), route),
  ).toThrow("conflict");
  l.close();
});
test("truncation blocks delivery until snapshot; rerun has separate identity", () => {
  const l = memory();
  l.ingest("base", batch("1", event(1)), route);
  expect(
    l.ingest("1", { ...batch("lost", event(2)), truncated: true }, route),
  ).toBe("gap");
  expect(() => l.pending()).toThrow("reconciliation");
  expect(l.checkpoint().cursor).toBe("1");
  l.snapshot("1", "fence", [route(event(3)), route(event(1, 2))]);
  expect(
    l
      .pending()
      .map((x) => x.revision)
      .sort(),
  ).toEqual([1, 3]);
  l.close();
});
test("non-GitHub subscription and cursor-bearing heartbeat need no GitHub fields", () => {
  const l = new Ledger(":memory:", {
    ...sub,
    source: "weather",
    name: "forecast",
  });
  l.snapshot(null, "a", []);
  l.ingest(
    "a",
    batch("b", { ...event(1), name: "forecast", data: { city: "Oslo" } }),
    () => ({ key: "Oslo", revision: 4, terminal: false }),
  );
  l.ingest("b", batch("c"), () => {
    throw Error("heartbeat not an event");
  });
  expect(l.pending()[0].revision).toBe(4);
  expect(l.checkpoint().cursor).toBe("c");
  l.close();
});

test("35 staggered failures, a gate, duplicates and reverse replay start once", async () => {
  const { simulate } = await import("../replay/delivery");
  const jobs = Array.from({ length: 36 }, (_, i) => ({
    jobId: String(i + 1),
    completedAt: new Date(1000 * i * 25).toISOString(),
    anchor: i === 35 ? null : "failure",
  }));
  expect(await simulate("127", 1, jobs)).toBe(1);
});
test("10-second poll model accounts for the second page only after fanout", async () => {
  const { pollCost } = await import("../replay/delivery");
  const jobs = Array.from({ length: 101 }, (_, i) => ({
    id: i,
    run_id: 42,
    run_attempt: 1,
    created_at: new Date(i === 100 ? 15000 : 0).toISOString(),
    completed_at: new Date(21000).toISOString(),
    conclusion: "success",
  }));
  expect(pollCost(jobs)).toBe(6);
});
