import type { Occurrence, Revision } from "../adapter/ledger";

// A projection of the approved CI route. The ledger is intentionally provider-neutral.
export function attemptRevision(event: Occurrence): Revision {
  const d = event.data as Record<string, unknown>;
  if (
    !d ||
    typeof d.repositoryId !== "string" ||
    typeof d.runId !== "string" ||
    !/^[1-9]\d{0,19}$/.test(d.repositoryId) ||
    !/^[1-9]\d{0,19}$/.test(d.runId) ||
    typeof d.attempt !== "number" ||
    !Number.isSafeInteger(d.attempt) ||
    d.attempt < 1 ||
    typeof d.revision !== "number" ||
    !Number.isSafeInteger(d.revision) ||
    d.revision < 1 ||
    typeof d.terminal !== "boolean"
  )
    throw Error("invalid attempt reference");
  return {
    key: `${d.repositoryId}:${d.runId}:${d.attempt}`,
    revision: d.revision,
    terminal: d.terminal,
  };
}
