import type { Destination } from "./ledger";

async function command(args: string[]) {
  const { HOME, PATH, T3CODE_HOME } = process.env;
  const proc = Bun.spawn(["t3", "workflow", ...args], {
    env: { HOME, PATH, T3CODE_HOME },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 30000,
  });
  const [code, text] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
  ]);
  if (code !== 0)
    throw Error(
      `t3 workflow ${args[0]} failed. Pending revisions remain in SQLite.`,
    );
  return text;
}
export function destination(run = command): Destination {
  return {
    async start(workflow, key, reference) {
      const result = JSON.parse(
        await run([
          "start",
          workflow,
          "--key",
          key,
          "--input",
          JSON.stringify({ key, reference }),
          "--json",
        ]),
      );
      return result.run.runId;
    },
    async applied(_, key) {
      const prefix = `ci:${key}`;
      const entries = JSON.parse(
        await run(["store", "list", prefix, "--json"]),
      );
      return (
        entries.find((entry: { key: string }) => entry.key === prefix)?.value ??
        null
      );
    },
    async signal({ workflow, key, signalId, revision, terminal }) {
      await run([
        "signal",
        JSON.stringify({ revision, terminal }),
        "--workflow",
        workflow,
        "--channel",
        key,
        "--id",
        signalId,
      ]);
    },
  };
}
