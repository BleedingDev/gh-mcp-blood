import type { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import type { Destination, Ledger, Occurrence, Revision } from "./ledger";

export async function bridge(options: {
  events: EventsClientExtension;
  name: string;
  ledger: Ledger;
  destination: Destination;
  route: (event: Occurrence) => Revision | null;
  snapshot: () => Promise<{ cursor: string; items: Revision[] }>;
  ready?: (mode: string) => void;
}) {
  const { events, name, ledger, destination, route, snapshot } = options;
  const state = ledger.checkpoint();
  if (state.gap)
    throw Error("Cursor gap: reconcile missed attempts before resuming");
  if (!state.cursor) {
    const initial = await snapshot();
    ledger.snapshot(null, initial.cursor, initial.items);
  }
  await ledger.dispatch(destination);
  let cursor = ledger.checkpoint().cursor!;
  const gap = new AbortController();
  const sub = await events.subscribe({
    name,
    cursor,
    onGap() {
      ledger.ingest(cursor, { cursor, events: [], truncated: true }, route);
      gap.abort();
    },
  });
  const stop = () => void sub.cancel();
  gap.signal.addEventListener("abort", stop, { once: true });
  if (gap.signal.aborted) stop();
  else options.ready?.(sub.deliveryMode);
  for await (const event of sub) {
    if (gap.signal.aborted) break;
    // The SDK exposes a safe prior cursor for partially consumed pages.
    const next = event.cursor ?? sub.cursor ?? cursor;
    ledger.ingest(
      cursor,
      { cursor: next, events: [event], truncated: false },
      route,
    );
    cursor = next;
    await ledger.dispatch(destination);
  }
  if (gap.signal.aborted)
    throw Error("Cursor gap: reconcile missed attempts before resuming");
}
