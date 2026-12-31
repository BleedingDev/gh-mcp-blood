import { Database } from "bun:sqlite";
import type { Outcome, Sample } from "./receiver";

type Expected = Pick<Sample, "run" | "attempt" | "job" | "completed" | "head">;
type Observation = Sample & {
  finished: number | null;
  outcome: Outcome | null;
};
const key = (r: Expected) => `${r.run}:${r.attempt}:${r.job}`;
// Count missing webhooks and logs against a separate, paginated GitHub census.
// A candidate is a nonempty digest, not a human-verified root cause.
export function score(expected: Expected[], rows: Observation[]) {
  if (!Array.isArray(expected) || !expected.length) throw Error("empty census");
  const index = new Map(rows.map((r) => [key(r), r]));
  const seen = new Set<string>();
  const delays: number[] = [];
  let missing = 0,
    unusable = 0;
  for (const e of expected) {
    if (
      ![e.run, e.attempt, e.job, e.completed].every(
        (n) => Number.isSafeInteger(n) && n > 0,
      ) ||
      !/^[a-f0-9]{40}$/.test(e.head) ||
      seen.has(key(e))
    )
      throw Error("invalid census");
    seen.add(key(e));
    const row = index.get(key(e));
    if (!row) {
      missing++;
      delays.push(Infinity);
      continue;
    }
    if (
      row.head !== e.head ||
      row.completed !== e.completed ||
      row.received < e.completed ||
      (row.finished !== null && row.finished < row.received)
    )
      throw Error("identity or clock mismatch");
    if (row.outcome !== "candidate" || row.finished === null) {
      unusable++;
      delays.push(Infinity);
      continue;
    }
    delays.push(row.finished - e.completed);
  }
  delays.sort((a, b) => a - b);
  const p95 = delays[Math.ceil(delays.length * 0.95) - 1];
  return {
    expected: delays.length,
    missing,
    unusable,
    candidateP95Ms: Number.isFinite(p95) ? p95 : null,
    timingPass: p95 < 12000 && !missing,
  };
}
if (import.meta.main) {
  const file = process.argv[2];
  if (!file) throw Error("supply independent census JSON");
  const db = new Database(".local/probe.sqlite", { readonly: true });
  try {
    const result = score(
      await Bun.file(file).json(),
      db
        .query(
          "SELECT run,attempt,job,head,completed,received,finished,outcome FROM samples",
        )
        .all() as Observation[],
    );
    console.log(JSON.stringify(result));
    if (!result.timingPass) process.exitCode = 1;
  } finally {
    db.close();
  }
}
