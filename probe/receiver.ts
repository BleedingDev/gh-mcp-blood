import { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";

export type Target = {
  repository: string;
  repositoryId: number;
  workflowId: number;
  branch: string;
};
export type Sample = {
  run: number;
  attempt: number;
  job: number;
  head: string;
  completed: number;
  received: number;
};
export type Outcome =
  | "candidate"
  | "unknown"
  | "unavailable"
  | "excluded"
  | "unresolved";
const integer = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const reply = (status: number) => new Response(null, { status });
export const BODY_LIMIT = 2 * 1024 * 1024;

export async function signedDelivery(request: Request, secret: string) {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/github")
    return reply(404);
  const sig = request.headers.get("x-hub-signature-256");
  if (!sig || !/^sha256=[0-9a-f]{64}$/.test(sig)) return reply(401);
  if (Number(request.headers.get("content-length")) > BODY_LIMIT)
    return reply(413);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > BODY_LIMIT) return reply(413);
  if (
    !timingSafeEqual(
      createHmac("sha256", secret).update(body).digest(),
      Buffer.from(sig.slice(7), "hex"),
    )
  )
    return reply(401);
  const delivery = request.headers.get("x-github-delivery");
  if (
    !delivery ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(delivery)
  )
    return reply(400);
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body),
    );
  } catch {
    return reply(400);
  }
  if (!payload || typeof payload !== "object") return reply(400);
  return { delivery, payload, event: request.headers.get("x-github-event") };
}

// A measurement inbox, not a notification service. No logs, credentials or
// untrusted job names are stored. Only the worker below can mark a candidate.
export class Probe {
  private db: Database;
  constructor(
    path: string,
    private target: Target,
    private secret: string,
  ) {
    if (
      !secret ||
      !integer(target.repositoryId) ||
      !integer(target.workflowId) ||
      !target.branch ||
      !/^[\w.-]+\/[\w.-]+$/.test(target.repository)
    )
      throw Error("missing or invalid probe configuration");
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS target(id INTEGER PRIMARY KEY,config TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS samples(delivery TEXT UNIQUE,run INTEGER,attempt INTEGER,job INTEGER,head TEXT,completed INTEGER,received INTEGER,finished INTEGER,outcome TEXT,PRIMARY KEY(run,attempt,job));`);
    const config = JSON.stringify([
      target.repositoryId,
      target.repository,
      target.workflowId,
      target.branch,
    ]);
    this.db.run("INSERT OR IGNORE INTO target VALUES(1,?)", [config]);
    if (
      (
        this.db.query("SELECT config FROM target WHERE id=1").get() as {
          config: string;
        }
      ).config !== config
    ) {
      this.db.close();
      throw Error("use a separate probe database per target");
    }
  }
  close() {
    this.db.close();
  }
  async receive(request: Request) {
    const received = Date.now();
    const signed = await signedDelivery(request, this.secret);
    if (signed instanceof Response) return signed;
    const { delivery, payload, event } = signed;
    if (event !== "workflow_job") return reply(204);
    const j = payload.workflow_job as Record<string, unknown>;
    const repo = payload.repository as { id: number; full_name: string };
    if (
      payload.action !== "completed" ||
      repo?.id !== this.target.repositoryId ||
      repo?.full_name !== this.target.repository
    )
      return reply(204);
    if (
      !j ||
      !integer(j.run_id) ||
      !integer(j.id) ||
      !integer(j.run_attempt) ||
      typeof j.head_sha !== "string" ||
      !/^[a-f0-9]{40}$/.test(j.head_sha) ||
      typeof j.completed_at !== "string" ||
      !Number.isFinite(Date.parse(j.completed_at))
    )
      return reply(400);
    if (
      j.head_branch !== this.target.branch ||
      !["failure", "timed_out", "startup_failure"].includes(
        String(j.conclusion),
      )
    )
      return reply(204);
    this.db.run(
      "INSERT INTO samples(delivery,run,attempt,job,head,completed,received) VALUES(?,?,?,?,?,?,?) ON CONFLICT(run,attempt,job) DO NOTHING",
      [
        delivery,
        j.run_id,
        j.run_attempt,
        j.id,
        j.head_sha,
        Date.parse(j.completed_at),
        received,
      ],
    );
    return reply(202);
  }
  rows() {
    return this.db
      .query(
        "SELECT run,attempt,job,head,completed,received,finished,outcome FROM samples ORDER BY received,job",
      )
      .all() as (Sample & {
      finished: number | null;
      outcome: Outcome | null;
    })[];
  }
  // One drain owner. Interrupted measurements remain in SQLite and keep their original clock.
  async drain(measure: (sample: Sample) => Promise<Outcome>) {
    while (true) {
      const job = this.db
        .query(
          "SELECT run,attempt,job,head,completed,received FROM samples WHERE outcome IS NULL ORDER BY received,job LIMIT 1",
        )
        .get() as Sample | null;
      if (!job) return;
      const outcome = await measure(job);
      this.db.run(
        "UPDATE samples SET finished=?,outcome=? WHERE run=? AND attempt=? AND job=?",
        [Date.now(), outcome, job.run, job.attempt, job.job],
      );
    }
  }
}
