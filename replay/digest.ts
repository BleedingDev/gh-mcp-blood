import { createHash } from "node:crypto";

export type Finding = { kind: string; location: string; message: string };
export type Digest = { findings: Finding[]; truncated: boolean };
export const sha = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

// Treat the subprocess and the log it processed as untrusted. Never echo its output in errors.
export function decode(bytes: Uint8Array): Digest {
  if (bytes.length > 4096) throw Error("digest exceeds 4096 bytes");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let value: Digest;
  try {
    value = JSON.parse(text);
  } catch {
    throw Error("invalid digest JSON");
  }
  if (
    !value ||
    Object.keys(value).sort().join() !== "findings,truncated" ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.findings) ||
    !value.findings.every(
      (f: Finding) =>
        f &&
        Object.keys(f).sort().join() === "kind,location,message" &&
        [f.kind, f.location, f.message].every(
          (s) => typeof s === "string" && !/[\p{Cc}]/u.test(s),
        ) &&
        f.kind.trim() &&
        (f.location.trim() || f.message.trim()),
    )
  )
    throw Error("invalid digest shape");
  return value;
}

// Group evidence, not job conclusions. Preserve paths, test names, expected values and case.
export function signature(f: Finding) {
  const normalize = (s: string) =>
    s
      .replace(/\/home\/runner\/work\/([^/\s]+)\/\1\//g, "")
      .replace(/\b(pid[=: ]+)\d+\b/gi, "$1#")
      .replace(/\s+/g, " ")
      .trim();
  const missingExport =
    f.kind === "esbuild" &&
    /^No matching export in "[^"]+" for import "[^"]+"$/.test(f.message);
  return sha(
    JSON.stringify([
      f.kind,
      missingExport ? "" : normalize(f.location),
      normalize(f.message),
    ]),
  );
}

export function extract(executable: string, log: Uint8Array) {
  const proc = Bun.spawnSync([executable], {
    stdin: log,
    env: {},
    stdout: "pipe",
    stderr: "pipe",
    timeout: 8000,
  });
  if (!proc.success) throw Error(`extractor failed (${proc.exitCode})`);
  const digest = decode(proc.stdout);
  return { digest, bytes: proc.stdout.length };
}
