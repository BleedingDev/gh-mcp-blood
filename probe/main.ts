import { accessSync, constants } from "node:fs";
import { resolve } from "node:path";
import { sampler } from "./measure";
import { BODY_LIMIT, Probe } from "./receiver";

if (process.argv[2] !== "--receive-only")
  throw Error("explicit --receive-only required");
const required = (key: string) => {
  const s = process.env[key];
  if (!s) throw Error(`missing ${key}`);
  return s;
};
const target = {
  repository: required("PROBE_REPOSITORY"),
  repositoryId: Number(required("PROBE_REPOSITORY_ID")),
  branch: required("PROBE_BRANCH"),
  workflowId: Number(required("PROBE_WORKFLOW_ID")),
};
const exe = resolve(".local/digest");
accessSync(exe, constants.X_OK);
process.umask(0o077);
const measure = sampler(target, required("PROBE_ACTIONS_READ_TOKEN"), exe);
const probe = new Probe(
  ".local/probe.sqlite",
  target,
  required("PROBE_WEBHOOK_SECRET"),
);
let running = false;
function kick() {
  if (running) return;
  running = true;
  setImmediate(async () => {
    try {
      await probe.drain(measure);
    } catch {
      console.error("Probe storage failure");
      process.exit(1);
    } finally {
      running = false;
    }
  });
}
Bun.serve({
  hostname: "127.0.0.1",
  port: 8787,
  maxRequestBodySize: BODY_LIMIT,
  async fetch(req) {
    const r = await probe.receive(req);
    if (r.status === 202) kick();
    return r;
  },
  error() {
    return new Response(null, { status: 500 });
  },
});
kick();
