import { createInterface } from "node:readline";
import { connect } from "../adapter/client";
import { example, target } from "./demo";
import { name } from "./store";

// Keep a real MCP endpoint open for an inspector without creating a GitHub webhook.
const token = process.env.GH_MCP_BLOOD_TOKEN;
if (!token) throw Error("Set GH_MCP_BLOOD_TOKEN for your local MCP client");
const app = example(":memory:", Number(process.env.PORT ?? 8787), token);
try {
  const { client, events } = await connect(app.endpoint, token);
  try {
    const stream = await events.subscribe({ name, delivery: "push" });
    const reader = stream[Symbol.asyncIterator]();
    const lines = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    console.log(`MCP: ${app.endpoint} | repo: ${target.repo} | runId: 123`);
    console.log(
      "Press Enter to send a failed shard. Type done to finish this attempt, or quit to exit.",
    );
    let attempt = 1,
      job = 0;
    for await (const line of lines) {
      if (line.trim() === "quit") break;
      if (line.trim() && line.trim() !== "done") {
        console.log("Use Enter, done, or quit.");
        continue;
      }
      const finish = line.trim() === "done";
      await app.post(finish ? null : ++job, attempt);
      const { value: event } = await reader.next();
      console.log(event.name, JSON.stringify(event.data));
      if (finish) attempt++;
    }
  } finally {
    await client.close();
  }
} finally {
  await app.stop();
}
