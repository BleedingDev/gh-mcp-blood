# gh-mcp-blood

Receive GitHub Actions webhooks, group failed jobs by diagnostic, and stream changes to MCP clients. Blood extracts the diagnostics. Bun runs the HTTP server, SQLite storage, and the MCP 2026-07-28 Events extension.

## Try it without a GitHub account

Use Blood 0.0.28 and Bun 1.4.5. Run these commands in the repository:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run demo
```

The demo starts a loopback server and connects an MCP client. It sends signed sample webhooks for two failed jobs and a completed run. Look for three `github.ci.attempt_changed` events and one `Missing property` diagnostic for jobs 12 and 34. The demo uses sample log bytes instead of contacting GitHub. It exits after checking the result.

## Try an MCP client

To keep the server open and send events by hand, run:

```sh
export GH_MCP_BLOOD_TOKEN="$(openssl rand -hex 32)"
bun run playground
```

Press Enter twice to fail two shards. Type `done` to finish the attempt. Press Enter again to start a rerun. Type `quit` to discard the in-memory data and stop the server.

Connect a Streamable HTTP client to `http://127.0.0.1:8787/mcp`. Set its `Authorization` header to `Bearer ` followed by the value of `GH_MCP_BLOOD_TOKEN`. Use the same token in both clients. Subscribe to `github.ci.attempt_changed` with empty arguments or use `bun run listen` in another terminal. Subscribers start with new events unless they supply a cursor.

Try these read-only tools after the first failure:

| Tool | Arguments |
| --- | --- |
| `github_get_run_failures` | `{"repo":"demo/project","runId":123,"runAttempt":1}` |
| `github_get_job_error` | `{"repo":"demo/project","jobId":1}` |
| `github_ci_snapshot` | `{}` |

## Connect GitHub

Stop the playground first. Set these environment variables, then run `bun run start`:

| Variable | Value |
| --- | --- |
| `GH_REPOSITORY` | Exact repository name, such as `owner/project` |
| `GH_REPOSITORY_ID` | Numeric repository ID from GitHub |
| `GH_BRANCH` | Exact head branch, such as `main` |
| `GH_ACTIONS_READ_TOKEN` | Token with Actions read access to that repository |
| `GITHUB_WEBHOOK_SECRET` | Random secret shared only with the GitHub webhook |
| `GH_MCP_BLOOD_TOKEN` | Separate random token for local MCP clients |
| `PORT` | Optional. Defaults to `8787` |

1. Forward only `POST /github` through an HTTPS reverse proxy to `http://127.0.0.1:8787/github`. Preserve the body and GitHub headers. Never expose `/mcp` publicly.
2. In GitHub, create a JSON webhook for **Workflow jobs** and **Workflow runs** with the matching secret. Check that the signed ping returns HTTP 200.
3. Run `bun run listen` with the same MCP token and port. Trigger a workflow on the configured branch. A failed job emits an event without waiting for the entire run. A completed run reports its conclusion. Use the actual repository, numeric run ID, and attempt in the tool calls above.

The server verifies signatures before parsing, accepts bodies up to 2 MiB, and commits jobs before acknowledging delivery. Four workers fetch each failed job log once. An eight-second timeout, an expired token, or a missing log yields `unavailable`. No findings means `unknown`. Neither means the job passed. The server does not renew GitHub tokens.

The server keeps the latest 10,000 event revisions for replay. It retains job digests and receipts separately in `.local/live.sqlite` until you remove the database. Use one database per repository and branch. No raw job logs go into SQLite. Treat digests as sensitive, untrusted text. The 4 KiB limit applies per job, not to the full run manifest.

## Use T3 Code

The [t3-ci skill](skills/t3-ci/SKILL.md) tells agents to use the native PR watch rather than timers. Add the HTTP endpoint and bearer header above to T3's MCP servers for read-only forensic tools. Tool registration alone does not wake a thread.

The optional workflow bridge requires a T3 build that loads workflow files. Enable **Settings > Labs > Workflows**, copy [ci-attempt.ts](workflows/ci-attempt.ts) into the `workflows` directory of the active T3 home, and run `bun run bridge` alongside the server. Use one bridge per database. It starts one `ci-attempt` workflow per failed attempt and signals newer revisions. The workflow records receipts and finishes on a terminal revision. It does not launch agents, push fixes, or rerun jobs.

The bridge saves its cursor and pending work in `.local/adapter.sqlite`. Restart it after a CLI failure. If the event history expires, the bridge stops rather than silently skipping the gap. Reconcile missed runs before starting with a new adapter database.

On ScriptedAlchemy T3 Fork `0.1.19-nightly.20261230.662`, the packaged loader failed with `Duration_namespaceObject is not defined` before evaluating the workflow. The demo, playground, server, and listener do not depend on that loader.

## Verify locally

```sh
bun run verify
printf '##[error]src/item.ts:4:8: Missing property\n' | .local/digest
```

The tests exercise the real HTTP transport, signed fixture deliveries, MCP push and poll replay, and the Blood binary. They substitute a test command runner for the T3 CLI.

`core/` reads one job log on stdin and returns a single JSON line with `findings` and `truncated`. Empty findings mean unknown. Maximum 25 MiB input, 8 KiB examined per line and 4,096 bytes output including newline. The extractor scans the entire bounded log, not just its tail. It does not yet isolate the failing step or fetch annotations. Treat every finding as untrusted: the line filter is not a guarantee of secret removal. Do not pipe private digests into agents or public output.

## Historical replay

```sh
bun run replay "$HOME/.local/share/gh-mcp-blood/replay/523aa2f8f50a"
```

The private corpus is deliberately not distributed with this repository. It contains the frozen `cases.json`, `<runId>.json` job arrays from both pages of each attempt, and `logs/<jobId>` byte streams. The runner checks the manifest and log hashes, verifies the failure census, and prints counts, never digest text. Its threshold is specific to the nine-run cohort. A label is a known file or diagnostic fragment, not a complete explanation. The evaluator checks the signature of the matched finding only, not every secondary finding. Labels were frozen before tuning; this is a regression set, not a holdout. Downstream aggregate jobs are replayed but excluded from extraction ratios.

The polling model counts one request per 100 visible jobs every ten seconds from first creation through the first tick at or after final completion. It excludes discovery, logs, network and retries. The delivery model produces synthetic revisions in completion order with duplicates, followed by terminal and reverse replay. `adapter/` persists opaque cursors, receipts, pending revisions and applied acknowledgements in SQLite. It requires a single dispatcher, a complete source snapshot with a cursor fence on bootstrap or truncation, and a destination with idempotent starts and signals. Signal acceptance is not evidence that work was applied. Tests inject crashes using a file-backed ledger; no T3 instance is contacted.

## Receive-only feasibility probe (disabled by default)

Do not start until a dedicated read-only GitHub App installation and an always-on HTTPS reverse proxy are approved. Publish only POST `/github`, preserve the raw signed body and delivery headers, limit requests to 2 MiB, and keep the listener on loopback. Provision `PROBE_REPOSITORY` (`owner/repo`), `PROBE_REPOSITORY_ID`, `PROBE_WORKFLOW_ID`, `PROBE_BRANCH`, `PROBE_WEBHOOK_SECRET`, and `PROBE_ACTIONS_READ_TOKEN` through the process environment. Never store credentials here. Use a short measurement window within the installation token lifetime; there is no token refresher. Use a single instance and a fresh private database per target.

The explicit entry point is `bun probe/main.ts --receive-only`. It accepts signed `workflow_job` completions, commits numeric IDs, SHA and timestamps before acknowledgement, then checks attempt metadata and fetches logs only for same-repository manual dispatches on the configured branch and workflow. The log fetch accepts only HTTPS Azure blob redirects, without forwarding authentication. The probe measures one attempt to obtain a candidate, not eventual availability; unsupported redirects and unavailable logs count against it. It stores neither raw logs nor digests. Stop the process to disable the receiver. No GitHub webhook is created by this command.

Use `bun probe/score.ts /absolute/path/to/census.json` against an **independently** paginated list of eligible primary failures, including missed deliveries. Supply a JSON array with numeric `run`, `attempt`, `job`, `completed` (epoch milliseconds) and string `head` (full SHA). Missing candidates count as infinite latency. The preliminary timing gate is p95 below 12 seconds and zero missed deliveries. A candidate is not yet a validated diagnosis. Audit the sample and clock quality separately. Do not infer the 15-second end-to-end target from this measurement.
