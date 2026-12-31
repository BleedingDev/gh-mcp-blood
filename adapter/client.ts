import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
export async function connect(endpoint: URL, token: string) {
  const events = new EventsClientExtension();
  const client = new Client(
    { name: "t3-mcp-events-adapter", version: "0.1.0" },
    { versionNegotiation: { mode: "auto" }, extensions: [events] },
  );
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
    },
  });
  await client.connect(transport);
  if (!events.supported) {
    await client.close();
    throw Error("Server did not advertise MCP Events");
  }
  return { client, events };
}
