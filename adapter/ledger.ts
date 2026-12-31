import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

// The route, not the ledger, knows what constitutes a unit of work. It returns
// identifiers only; never carry upstream prose into a workflow or its command line.
export type Revision = { key: string; revision: number; terminal: boolean };
export type Occurrence = {
  eventId: string;
  name: string;
  data: unknown;
  timestamp: string;
};
export type Subscription = {
  source: string;
  name: string;
  argumentsKey: string;
  workflow: string;
};
export type Batch = {
  cursor: string;
  truncated: boolean;
  events: Occurrence[];
};
export type Pending = Revision & {
  reference: string;
  workflow: string;
  runId: string | null;
  signalId: string;
};
export type Destination = {
  start(workflow: string, key: string, reference: string): Promise<string>;
  signal(request: Pending): Promise<void>;
  applied(workflow: string, key: string): Promise<number | null>;
};
const hash = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const valid = (s: unknown) =>
  typeof s === "string" && s.length > 0 && s.length <= 2048;

export class Ledger {
  private db: Database;
  private scope: string;
  private sub: Subscription;
  constructor(path: string, sub: Subscription) {
    this.sub = { ...sub };
    this.scope = hash([sub.source, sub.name, sub.argumentsKey, sub.workflow]);
    this.db = new Database(path, { create: true, strict: true });
    this.db
      .exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS checkpoints(scope TEXT PRIMARY KEY, cursor TEXT, gap INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(scope TEXT, event TEXT, content TEXT NOT NULL, PRIMARY KEY(scope,event));
      CREATE TABLE IF NOT EXISTS work(scope TEXT, key TEXT, reference TEXT NOT NULL, revision INTEGER NOT NULL, terminal INTEGER NOT NULL,
        runId TEXT, applied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,key));`);
    this.db.run("INSERT OR IGNORE INTO checkpoints VALUES (?,NULL,0)", [
      this.scope,
    ]);
  }
  close() {
    this.db.close();
  }
  checkpoint() {
    return this.db
      .query("SELECT cursor,gap FROM checkpoints WHERE scope=?")
      .get(this.scope) as { cursor: string | null; gap: number };
  }
  private merge(item: Revision) {
    if (
      !valid(item.key) ||
      !Number.isSafeInteger(item.revision) ||
      item.revision < 1 ||
      typeof item.terminal !== "boolean"
    )
      throw Error("invalid revision");
    const key = hash([this.sub.source, this.sub.workflow, item.key]);
    const last = this.db
      .query("SELECT revision,terminal FROM work WHERE scope=? AND key=?")
      .get(this.scope, key) as { revision: number; terminal: number } | null;
    if (last) {
      if (item.revision < last.revision) return;
      if (item.revision === last.revision && !!last.terminal === item.terminal)
        return;
      // Late evidence can update the manifest but cannot restart a completed workflow.
      if (last.terminal && item.terminal) return;
      if (last.terminal || item.revision === last.revision)
        throw Error("conflicting or post-terminal revision; reconcile");
    }
    this.db.run(
      `INSERT INTO work(scope,key,reference,revision,terminal) VALUES(?,?,?,?,?) ON CONFLICT(scope,key)
      DO UPDATE SET revision=excluded.revision, terminal=excluded.terminal`,
      [this.scope, key, item.key, item.revision, +item.terminal],
    );
  }
  // Snapshot must include all outstanding attempts at a source-supplied fence.
  // Never treat SEP cursor:null (start from now) as a historical snapshot.
  snapshot(expected: string | null, cursor: string, items: Revision[]) {
    this.db
      .transaction(() => {
        const state = this.checkpoint();
        if (
          !valid(cursor) ||
          state.cursor !== expected ||
          (expected !== null && !state.gap)
        )
          throw Error("unexpected snapshot");
        for (const item of items) this.merge(item);
        this.db.run("UPDATE checkpoints SET cursor=?,gap=0 WHERE scope=?", [
          cursor,
          this.scope,
        ]);
      })
      .immediate();
  }
  ingest(
    expected: string,
    batch: Batch,
    route: (event: Occurrence) => Revision | null,
  ) {
    return this.db
      .transaction(() => {
        const state = this.checkpoint();
        if (state.gap || !valid(expected) || state.cursor !== expected)
          throw Error("stale or unfenced subscription");
        if (batch.truncated === true) {
          this.db.run("UPDATE checkpoints SET gap=1 WHERE scope=?", [
            this.scope,
          ]);
          return "gap" as const;
        }
        if (
          batch.truncated !== false ||
          !valid(batch.cursor) ||
          !Array.isArray(batch.events)
        )
          throw Error("invalid batch");
        for (const e of batch.events) {
          if (
            e.name !== this.sub.name ||
            !valid(e.eventId) ||
            !valid(e.timestamp) ||
            !Number.isFinite(Date.parse(e.timestamp))
          )
            throw Error("invalid occurrence");
          const item = route(e);
          const content = hash(
            item && [item.key, item.revision, item.terminal],
          );
          const prior = this.db
            .query("SELECT content FROM receipts WHERE scope=? AND event=?")
            .get(this.scope, e.eventId) as { content: string } | null;
          if (prior && prior.content !== content)
            throw Error("event ID conflict");
          if (prior) continue;
          this.db.run("INSERT INTO receipts VALUES(?,?,?)", [
            this.scope,
            e.eventId,
            content,
          ]);
          if (item) this.merge(item);
        }
        this.db.run("UPDATE checkpoints SET cursor=? WHERE scope=?", [
          batch.cursor,
          this.scope,
        ]);
        return "committed" as const;
      })
      .immediate();
  }
  pending(): Pending[] {
    if (this.checkpoint().gap) throw Error("reconciliation required");
    const rows = this.db
      .query(
        "SELECT key,reference,revision,terminal,runId FROM work WHERE scope=? AND revision>applied ORDER BY key",
      )
      .all(this.scope) as (Revision & {
      reference: string;
      runId: string | null;
    })[];
    return rows.map((r) => ({
      ...r,
      terminal: !!r.terminal,
      workflow: this.sub.workflow,
      signalId: hash([r.key, r.revision]),
    }));
  }
  // Single dispatcher per subscription. A lost CLI reply must replay the same key/ID.
  // Buffered and delivered are not acknowledgement that a workflow applied the revision.
  async dispatch(dest: Destination) {
    for (const item of this.pending()) {
      if (!item.runId) {
        const runId = await dest.start(item.workflow, item.key, item.reference);
        if (!valid(runId)) throw Error("start did not confirm a run");
        this.db.run("UPDATE work SET runId=? WHERE scope=? AND key=?", [
          runId,
          this.scope,
          item.key,
        ]);
        item.runId = runId;
      }
      const ack = await dest.applied(item.workflow, item.key);
      if (ack !== null && (!Number.isSafeInteger(ack) || ack < 0))
        throw Error("invalid receipt");
      if (ack === null || ack < item.revision) {
        await dest.signal(item);
        continue;
      }
      this.db.run(
        "UPDATE work SET applied=max(applied,?) WHERE scope=? AND key=?",
        [item.revision, this.scope, item.key],
      );
    }
  }
}
