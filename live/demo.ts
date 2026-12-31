import { createHmac, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { connect } from "../adapter/client";
import { serve } from "./server";
import { name } from "./store";

export const target = { repo: "demo/project", repositoryId: 7, branch: "main" };
export const sample = () =>
  Buffer.from("##[error]src/item.ts:4:8: Missing property\n");
export function delivery(
  secret: string,
  jobId: number | null,
  attempt = 1,
  deliveryId: string = randomUUID(),
) {
  const event = jobId === null ? "workflow_run" : "workflow_job";
  const body = JSON.stringify({
    repository: { id: target.repositoryId, full_name: target.repo },
    action: "completed",
    [event]: {
      id: jobId ?? 123,
      run_id: 123,
      run_attempt: attempt,
      head_sha: "a".repeat(40),
      head_branch: "main",
      conclusion: "failure",
      name: "Untrusted job name",
    },
  });
  return {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": deliveryId,
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  };
}
export function example(
  path = ":memory:",
  port = 0,
  token: string = randomUUID(),
) {
  const secret = randomUUID();
  const server = serve({
    target,
    path,
    port,
    secret,
    token,
    executable: resolve(".local/digest"),
    log: async () => sample(),
  });
  return {
    ...server,
    secret,
    token,
    endpoint: new URL("mcp", server.url),
    async post(job: number | null, attempt = 1) {
      const response = await fetch(
        new URL("github", server.url),
        delivery(secret, job, attempt),
      );
      assert.equal(response.status, 202);
    },
  };
}
export async function demo() {
  const app = example();
  try {
    const { client, events } = await connect(app.endpoint, app.token);
    try {
      const stream = await events.subscribe({ name, delivery: "push" });
      console.log(`MCP connected at ${app.endpoint} (${stream.deliveryMode})`);
      const reader = stream[Symbol.asyncIterator]();
      for (const [index, job] of [12, 34, null].entries()) {
        await app.post(job);
        const { value: event } = await reader.next();
        assert.equal(event.data.revision, index + 1);
        assert.equal(event.data.terminal, job === null);
        console.log(event.name, JSON.stringify(event.data));
      }
      const result = await client.callTool({
        name: "github_get_run_failures",
        arguments: { repo: target.repo, runId: 123, runAttempt: 1 },
      });
      assert(!result.isError && result.content[0]?.type === "text");
      const report = JSON.parse(result.content[0].text);
      assert.deepEqual(report.groups[0].jobs, [12, 34]);
      console.log(
        "github_get_run_failures:",
        JSON.stringify(report.groups, null, 2),
      );
      console.log(
        "PASS: two signed job failures, one shared diagnostic, one completed attempt.",
      );
    } finally {
      await client.close();
    }
  } finally {
    await app.stop();
  }
}
if (import.meta.main) {
  const deadline = setTimeout(() => {
    console.error("No event received within 15s");
    process.exit(1);
  }, 15000);
  try {
    await demo();
  } finally {
    clearTimeout(deadline);
  }
}
