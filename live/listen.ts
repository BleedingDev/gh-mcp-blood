import { connect } from "../adapter/client";
import { Ledger } from "../adapter/ledger";
import { bridge } from "../adapter/bridge";
import { destination } from "../adapter/t3";
import { attemptRevision } from "../replay/route";
import { name, payloadSchema } from "./store";

process.umask(0o077);
const url = new URL(`http://127.0.0.1:${Number(process.env.PORT ?? 8787)}/mcp`);
const token = process.env.GH_MCP_BLOOD_TOKEN;
if (!token) throw Error("Missing GH_MCP_BLOOD_TOKEN");
const { client, events } = await connect(url, token);
try {
  if (process.argv[2] === "--t3") {
    const ledger = new Ledger(".local/adapter.sqlite", {
      source: url.href,
      name,
      argumentsKey: "{}",
      workflow: "ci-attempt",
    });
    try {
      await bridge({
        events,
        name,
        ledger,
        destination: destination(),
        async snapshot() {
          const response = await client.callTool({
            name: "github_ci_snapshot",
            arguments: {},
          });
          if (response.isError || response.content[0]?.type !== "text")
            throw Error("Snapshot unavailable");
          const { cursor, attempts } = JSON.parse(response.content[0].text);
          return {
            cursor,
            items: attempts.map((data: unknown) =>
              attemptRevision({
                name,
                data,
                eventId: "snapshot",
                timestamp: new Date().toISOString(),
              }),
            ),
          };
        },
        route(event) {
          const data = payloadSchema.parse(event.data);
          return data.failedJobs > 0 ? attemptRevision(event) : null;
        },
        ready: (mode) => console.log(`T3 adapter subscribed (${mode})`),
      });
    } finally {
      ledger.close();
    }
  } else {
    const stream = await events.subscribe({
      name,
      onGap: () => console.error("Missed events: check the latest manifest"),
    });
    console.log(`Listening for ${name} (${stream.deliveryMode})`);
    for await (const event of stream)
      console.log(JSON.stringify(payloadSchema.parse(event.data)));
  }
} finally {
  await client.close();
}
