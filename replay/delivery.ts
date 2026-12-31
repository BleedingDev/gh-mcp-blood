import { type Destination, Ledger, type Occurrence } from "../adapter/ledger";
import { attemptRevision } from "./route";

export type Timing = {
  id: number;
  run_id: number;
  run_attempt: number;
  created_at: string;
  completed_at: string;
  conclusion: string;
};
// Model page fetches only. No transport latency or log availability is inferred.
export function pollCost(jobs: Timing[]) {
  const created = jobs.map((j) => Date.parse(j.created_at));
  const end = Math.max(...jobs.map((j) => Date.parse(j.completed_at)));
  const start = Math.min(...created);
  if (
    !Number.isFinite(end - start) ||
    end < start ||
    end - start > 7 * 86400000
  )
    throw Error("invalid simulation window");
  let requests = 0;
  for (let t = start; t < end + 10000; t += 10000)
    requests += Math.ceil(created.filter((at) => at <= t).length / 100);
  return requests;
}

// A deterministic fault-injection run, not a GitHub or T3 client. Reproduce
// staggered completion order, then redeliver the entire history backwards.
export async function simulate(
  runId: string,
  attempt: number,
  failures: { jobId: string; completedAt: string; anchor: string | null }[],
) {
  const sub = {
    source: "replay",
    name: "github.ci.attempt_changed",
    argumentsKey: "{}",
    workflow: "triage",
  };
  const ledger = new Ledger(":memory:", sub);
  let starts = 0,
    applied = 0,
    cursor = "base",
    pageNumber = 0;
  const dest: Destination = {
    async start() {
      starts++;
      return "mock-run";
    },
    async signal(item) {
      applied = Math.max(applied, item.revision);
    },
    async applied() {
      return applied;
    },
  };
  const events: Occurrence[] = [];
  function deliver(page: Occurrence[]) {
    const next = `page-${++pageNumber}`;
    ledger.ingest(
      cursor,
      { cursor: next, truncated: false, events: page },
      attemptRevision,
    );
    cursor = next;
  }
  try {
    ledger.snapshot(null, cursor, []);
    const sorted = failures.toSorted((a, b) =>
      a.completedAt.localeCompare(b.completedAt),
    );
    for (const job of sorted) {
      if (job.anchor === null) continue;
      const revision = events.length + 1;
      const e = {
        eventId: `${runId}:${attempt}:${job.jobId}`,
        name: sub.name,
        timestamp: job.completedAt,
        data: { repositoryId: "1", runId, attempt, revision, terminal: false },
      };
      events.push(e);
      deliver([e, e]);
      await ledger.dispatch(dest);
    }
    if (!events.length) throw Error("missing primary failures");
    const final = {
      eventId: `${runId}:${attempt}:close`,
      name: sub.name,
      timestamp: sorted[sorted.length - 1].completedAt,
      data: {
        repositoryId: "1",
        runId,
        attempt,
        revision: events.length + 1,
        terminal: true,
      },
    };
    deliver([final, ...events.toReversed()]);
    await ledger.dispatch(dest);
    await ledger.dispatch(dest);
    if (
      starts !== 1 ||
      applied !== events.length + 1 ||
      ledger.pending().length
    )
      throw Error("delivery invariant failed");
    return starts;
  } finally {
    ledger.close();
  }
}
