import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { signature, type Digest } from "../replay/digest";

export const name = "github.ci.attempt_changed";
export const payloadSchema = z.object({
  repositoryId: z.string(),
  runId: z.string(),
  attempt: z.number(),
  revision: z.number(),
  headSha: z.string(),
  failedJobs: z.number(),
  terminal: z.boolean(),
  conclusion: z.string().nullable(),
});
type Payload = z.infer<typeof payloadSchema>;
const id = z.number().int().positive();
const base = z.object({
  id,
  run_attempt: id,
  head_sha: z.string().regex(/^[a-f0-9]{40}$/),
  head_branch: z.string(),
  conclusion: z.string().regex(/^[a-z_]{1,32}$/),
});
const job = base.extend({ run_id: id });
const repository = z.object({ id, full_name: z.string() });
export type Target = { repo: string; repositoryId: number; branch: string };
type Row = { at: number; data: string; seq: number };
type Work = { job: number; run: number; attempt: number };
export class Store {
  private db: Database;
  readonly epoch: string;
  constructor(
    path: string,
    readonly target: Target,
  ) {
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(target.repo) ||
      !id.safeParse(target.repositoryId).success ||
      !target.branch
    )
      throw Error("Invalid repository, ID or branch");
    this.db = new Database(path, {
      create: true,
      strict: true,
      safeIntegers: false,
    });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS config(id INTEGER PRIMARY KEY, target TEXT, epoch TEXT);
      CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS runs(run INTEGER,attempt INTEGER,head TEXT,revision INTEGER DEFAULT 0,conclusion TEXT,closed INTEGER DEFAULT 0,PRIMARY KEY(run,attempt));
      CREATE TABLE IF NOT EXISTS jobs(job INTEGER PRIMARY KEY,run INTEGER,attempt INTEGER,status TEXT DEFAULT 'pending',digest TEXT);
      CREATE INDEX IF NOT EXISTS by_run ON jobs(run,attempt,status);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER,data TEXT);`);
    const config = JSON.stringify([
      target.repo,
      target.repositoryId,
      target.branch,
    ]);
    this.db.run("INSERT OR IGNORE INTO config VALUES(1,?,?)", [
      config,
      randomUUID(),
    ]);
    const saved = this.db.query("SELECT target,epoch FROM config").get() as {
      target: string;
      epoch: string;
    };
    if (saved.target !== config) {
      this.db.close();
      throw Error("Use a separate database for each repository and branch");
    }
    this.epoch = saved.epoch;
  }
  close() {
    this.db.close();
  }
  accept(delivery: string, event: string | null, p: Record<string, unknown>) {
    if (event === "ping") return 200;
    if (
      p.action !== "completed" ||
      (event !== "workflow_job" && event !== "workflow_run")
    )
      return 204;
    const repo = repository.safeParse(p.repository);
    if (
      !repo.success ||
      repo.data.id !== this.target.repositoryId ||
      repo.data.full_name !== this.target.repo
    )
      return 204;
    const item =
      event === "workflow_job"
        ? job.safeParse(p.workflow_job)
        : base.safeParse(p.workflow_run);
    if (!item.success) return 400;
    const j = item.data;
    if (j.head_branch !== this.target.branch) return 204;
    const failed = "run_id" in j;
    if (
      failed &&
      !["failure", "timed_out", "startup_failure"].includes(j.conclusion)
    )
      return 204;
    const run = failed ? Number(j.run_id) : j.id,
      attempt = j.run_attempt;
    return this.db
      .transaction(() => {
        if (
          !this.db.run("INSERT OR IGNORE INTO deliveries VALUES(?)", [delivery])
            .changes
        )
          return 202;
        this.db.run(
          "INSERT OR IGNORE INTO runs(run,attempt,head) VALUES(?,?,?)",
          [run, attempt, j.head_sha],
        );
        if (
          !this.db
            .query("SELECT 1 FROM runs WHERE run=? AND attempt=? AND head=?")
            .get(run, attempt, j.head_sha)
        )
          return 409;
        if (failed) {
          this.db.run(
            "INSERT OR IGNORE INTO jobs(job,run,attempt) VALUES(?,?,?)",
            [j.id, run, attempt],
          );
        } else if (
          this.db.run(
            "UPDATE runs SET conclusion=? WHERE run=? AND attempt=? AND conclusion IS NULL",
            [j.conclusion, run, attempt],
          ).changes
        ) {
          this.publish(run, attempt);
        }
        return 202;
      })
      .immediate();
  }
  pending(limit: number) {
    return this.db
      .query(
        "SELECT job,run,attempt FROM jobs WHERE status='pending' ORDER BY job LIMIT ?",
      )
      .all(limit) as Work[];
  }
  finish(work: Work, digest: Digest | null) {
    this.db
      .transaction(() => {
        const { job, run, attempt } = work;
        if (
          this.db.run(
            "UPDATE jobs SET status=?,digest=? WHERE job=? AND status='pending'",
            [
              digest
                ? digest.findings.length
                  ? "candidate"
                  : "unknown"
                : "unavailable",
              digest ? JSON.stringify(digest) : null,
              job,
            ],
          ).changes
        )
          this.publish(run, attempt);
      })
      .immediate();
  }
  private publish(run: number, attempt: number) {
    const state = this.db
      .query(
        `SELECT head,revision,conclusion,closed,
      (SELECT count(*) FROM jobs WHERE run=?1 AND attempt=?2 AND status!='pending') AS failed,
      (SELECT count(*) FROM jobs WHERE run=?1 AND attempt=?2 AND status='pending') AS pending
      FROM runs WHERE run=?1 AND attempt=?2`,
      )
      .get(run, attempt) as {
      head: string;
      revision: number;
      conclusion: string | null;
      closed: number;
      failed: number;
      pending: number;
    };
    // Never close while previously received job evidence is in flight.
    if (state.conclusion && state.pending && !state.failed) return;
    const terminal = (!!state.conclusion && !state.pending) || !!state.closed;
    const data: Payload = {
      repositoryId: String(this.target.repositoryId),
      runId: String(run),
      attempt,
      revision: state.revision + 1,
      headSha: state.head,
      failedJobs: state.failed,
      terminal,
      conclusion: terminal ? state.conclusion : null,
    };
    this.db.run(
      "UPDATE runs SET revision=?,closed=? WHERE run=? AND attempt=?",
      [data.revision, +terminal, run, attempt],
    );
    this.db.run("INSERT INTO events(at,data) VALUES(?,?)", [
      Date.now(),
      JSON.stringify(data),
    ]);
    this.db.run(
      "DELETE FROM events WHERE seq <= (SELECT max(seq) FROM events)-10000",
    );
  }
  snapshot() {
    // A single SQLite read transaction fences the snapshot against concurrent deliveries.
    return this.db.transaction(() => {
      const attempts = this.db
        .query(
          `SELECT run,attempt,revision FROM runs WHERE revision>0 AND closed=0`,
        )
        .all() as { run: number; attempt: number; revision: number }[];
      return {
        cursor: this.page(null).cursor,
        attempts: attempts.map((row) => ({
          repositoryId: String(this.target.repositoryId),
          runId: String(row.run),
          attempt: row.attempt,
          revision: row.revision,
          terminal: false,
        })),
      };
    })();
  }
  page(cursor: string | null, limit = 100, maxAgeMs?: number) {
    const { lo, hi } = this.db
      .query(
        "SELECT (SELECT min(seq) FROM events) lo,(SELECT max(seq) FROM events) hi",
      )
      .get() as { lo: number | null; hi: number | null };
    const top = hi ?? 0;
    const pos =
      cursor === null
        ? top
        : cursor.startsWith(this.epoch + ":")
          ? Number(cursor.slice(this.epoch.length + 1))
          : NaN;
    const truncated =
      !Number.isSafeInteger(pos) || pos < (lo ?? 1) - 1 || pos > top;
    const rows = this.db
      .query(
        "SELECT seq,at,data FROM events WHERE seq>? AND at>=? ORDER BY seq LIMIT ?",
      )
      .all(
        truncated ? (lo ?? 1) - 1 : pos,
        maxAgeMs === undefined ? 0 : Date.now() - maxAgeMs,
        limit,
      ) as Row[];
    const end = rows.at(-1)?.seq ?? top;
    return {
      cursor: `${this.epoch}:${end}`,
      truncated,
      hasMore: end < top,
      events: rows.map((r) => ({
        eventId: `${this.epoch}:${r.seq}`,
        timestamp: new Date(r.at).toISOString(),
        data: JSON.parse(r.data) as Payload,
      })),
    };
  }
  manifest(run: number, attempt?: number) {
    const state = this.db
      .query(
        "SELECT run,attempt,head,conclusion,revision,closed FROM runs WHERE run=? AND (? IS NULL OR attempt=?) ORDER BY attempt DESC LIMIT 1",
      )
      .get(run, attempt ?? null, attempt ?? null) as {
      attempt: number;
      closed: number;
    } | null;
    if (!state) return null;
    const jobs = this.db
      .query(
        "SELECT job,status,digest FROM jobs WHERE run=? AND attempt=? ORDER BY job",
      )
      .all(run, state.attempt) as {
      job: number;
      status: string;
      digest: string | null;
    }[];
    const groups = new Map<
      string,
      {
        fingerprint: string;
        finding: Digest["findings"][number];
        jobs: number[];
      }
    >();
    for (const job of jobs) {
      if (!job.digest) continue;
      for (const finding of (JSON.parse(job.digest) as Digest).findings) {
        const fingerprint = signature(finding);
        const group = groups.get(fingerprint) ?? {
          fingerprint,
          finding,
          jobs: [] as number[],
        };
        if (!group.jobs.includes(job.job)) group.jobs.push(job.job);
        groups.set(fingerprint, group);
      }
    }
    return {
      untrusted: true,
      repo: this.target.repo,
      ...state,
      terminal: !!state.closed,
      jobs: jobs.map(({ job, status }) => ({ job, status })),
      groups: [...groups.values()],
    };
  }
  detail(job: number) {
    const row = this.db
      .query("SELECT run,attempt,job,status,digest FROM jobs WHERE job=?")
      .get(job) as { digest: string | null } | null;
    return row
      ? {
          untrusted: true,
          ...row,
          digest: row.digest ? JSON.parse(row.digest) : null,
        }
      : null;
  }
}
