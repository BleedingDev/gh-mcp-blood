import { extract } from "../replay/digest";
import type { Outcome, Sample, Target } from "./receiver";

type Get = (url: string, options: RequestInit) => Promise<Response>;
const LIMIT = 25 * 1024 * 1024;
async function bounded(response: Response, limit: number) {
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get("content-length")) > limit
  )
    throw Error("missing or oversized response");
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw Error("body too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks, size);
}
// Credentials are sent only to api.github.com. No automatic redirect or log URL retention.
export function actions(repository: string, token: string, get: Get = fetch) {
  if (!token) throw Error("missing read-only installation token");
  let pausedUntil = 0;
  const api = async (path: string, signal: AbortSignal) => {
    if (Date.now() < pausedUntil) throw Error("probe paused");
    const res = await get(
      `https://api.github.com/repos/${repository}/actions/${path}`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "user-agent": "gh-mcp-blood",
        },
        signal,
        redirect: "manual",
      },
    );
    if (
      res.status === 429 ||
      res.status === 403 ||
      res.headers.get("x-ratelimit-remaining") === "0"
    ) {
      const retry = Number(res.headers.get("retry-after")) || 60;
      pausedUntil = Math.max(
        Date.now() + retry * 1000,
        Number(res.headers.get("x-ratelimit-reset")) * 1000 || 0,
      );
    }
    return res;
  };
  async function log(jobId: number, signal: AbortSignal) {
    const redirect = await api(`jobs/${jobId}/logs`, signal);
    if (redirect.status !== 302) throw Error("log download unavailable");
    const url = new URL(redirect.headers.get("location") ?? "");
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      !url.hostname.endsWith(".blob.core.windows.net")
    )
      throw Error("log download unavailable");
    const log = await bounded(
      await get(url.href, { redirect: "error", signal }),
      LIMIT,
    );
    return log;
  }
  return { api, log };
}

export function sampler(
  target: Target,
  token: string,
  executable: string,
  get: Get = fetch,
) {
  const { api, log } = actions(target.repository, token, get);
  const runs = new Map<string, boolean>();
  return async (job: Sample): Promise<Outcome> => {
    const key = `${job.run}:${job.attempt}:${job.head}`;
    const signal = AbortSignal.timeout(12000);
    if (!runs.has(key)) {
      try {
        const run = JSON.parse(
          (
            await bounded(
              await api(`runs/${job.run}/attempts/${job.attempt}`, signal),
              1024 * 1024,
            )
          ).toString(),
        );
        if (
          run.id !== job.run ||
          run.run_attempt !== job.attempt ||
          run.head_sha !== job.head ||
          !run.workflow_id ||
          !run.head_repository?.id ||
          !run.event ||
          !run.head_branch
        )
          return "unresolved";
        runs.set(
          key,
          run.workflow_id === target.workflowId &&
            run.event === "workflow_dispatch" &&
            run.head_branch === target.branch &&
            run.head_repository.id === target.repositoryId,
        );
      } catch {
        return "unresolved";
      }
    }
    if (!runs.get(key)) return "excluded";
    try {
      const bytes = await log(job.job, signal);
      return extract(executable, bytes).digest.findings.length
        ? "candidate"
        : "unknown";
    } catch {
      return "unavailable";
    }
  };
}
