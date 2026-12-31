import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pollCost, simulate, type Timing } from "./delivery";
import { extract, sha, signature } from "./digest";

type Job = {
  jobId: string;
  completedAt: string;
  sha256: string;
  anchor: string | null;
  group: string;
};
type Run = {
  runId: string;
  attempt: number;
  jobCount: number;
  failures: Job[];
};
const dir = process.argv[2];
if (!dir) throw Error("usage: bun run replay <private corpus directory>");
const file = readFileSync(join(dir, "cases.json"));
if (
  sha(file) !==
  "523aa2f8f50a3e4e7c2af5b1dc8690f6fd70f67647b5169ffdaf362ea61b7f47"
)
  throw Error("frozen cohort labels or metadata changed");
const cases: Run[] = JSON.parse(file.toString());
const executable = resolve(".local/digest");
const seen = new Set<string>();
let primary = 0,
  matched = 0,
  raw = 0,
  bytes = 0,
  largest = 0,
  collisions = 0,
  splits = 0,
  aggregates = 0;
let simulatedStarts = 0,
  pollPageReads = 0;
const attempts = new Set<string>();
for (const run of cases) {
  const key = `${run.runId}:${run.attempt}`;
  if (
    !/^\d+$/.test(run.runId) ||
    !Number.isSafeInteger(run.attempt) ||
    run.attempt < 1 ||
    attempts.has(key) ||
    run.jobCount !== 126 ||
    !run.failures.length
  )
    throw Error("invalid or duplicate attempt");
  attempts.add(key);
  const jobs: Timing[] = JSON.parse(
    readFileSync(join(dir, `${run.runId}.json`), "utf8"),
  );
  const failed = jobs.filter((j) => j.conclusion === "failure");
  if (
    jobs.length !== run.jobCount ||
    new Set(jobs.map((j) => j.id)).size !== run.jobCount ||
    jobs.some(
      (j) => String(j.run_id) !== run.runId || j.run_attempt !== run.attempt,
    ) ||
    failed.length !== run.failures.length ||
    !failed.every((j) =>
      run.failures.some(
        (f) => f.jobId === String(j.id) && f.completedAt === j.completed_at,
      ),
    )
  )
    throw Error("job census mismatch");
  pollPageReads += pollCost(jobs);
  simulatedStarts += await simulate(run.runId, run.attempt, run.failures);
  const classes = new Map<string, string>(),
    groups = new Map<string, string>();
  let useful = 0,
    count = 0;
  for (const job of run.failures) {
    if (
      !/^\d+$/.test(job.jobId) ||
      seen.has(job.jobId) ||
      !job.group ||
      !Number.isFinite(Date.parse(job.completedAt))
    )
      throw Error("invalid or duplicate job");
    seen.add(job.jobId);
    const path = join(dir, "logs", job.jobId);
    if (statSync(path).size > 25 * 1024 * 1024) throw Error("oversize fixture");
    const log = readFileSync(path);
    if (sha(log) !== job.sha256) throw Error(`fixture changed: ${job.jobId}`);
    const result = extract(executable, log);
    if (job.anchor === null) {
      aggregates++;
      continue;
    }
    if (!job.anchor.trim() || !log.includes(job.anchor))
      throw Error("invalid anchor");
    raw += log.length;
    bytes += result.bytes;
    largest = Math.max(largest, result.bytes);
    count++;
    primary++;
    const anchor = job.anchor;
    const evidence = result.digest.findings.find(
      (f) => f.location.includes(anchor) || f.message.includes(anchor),
    );
    if (!evidence) {
      console.error(`missing labelled evidence: ${job.jobId}`);
      continue;
    }
    useful++;
    matched++;
    const fp = signature(evidence);
    if (classes.has(fp) && classes.get(fp) !== job.group) collisions++;
    if (groups.has(job.group) && groups.get(job.group) !== fp) splits++;
    classes.set(fp, job.group);
    groups.set(job.group, fp);
  }
  console.log(
    JSON.stringify({
      attempt: key,
      primary: count,
      matched: useful,
      labelledSignatures: classes.size,
    }),
  );
}
const reduction = 1 - bytes / raw;
const pass =
  attempts.size === 9 &&
  aggregates === 9 &&
  primary === 58 &&
  matched / primary >= 0.9 &&
  reduction > 0.98 &&
  !collisions &&
  !splits;
console.log(
  JSON.stringify({
    corpus: sha(file),
    simulatedStarts,
    pollPageReads,
    primary,
    aggregates,
    matched,
    raw,
    bytes,
    largest,
    reduction,
    collisions,
    splits,
    pass,
  }),
);
if (!pass) process.exitCode = 1;
