# gh-mcp-blood

Offline implementation and timing gate for push-first GitHub Actions triage. No automatic registration, GitHub writes, agent launches or background jobs. This is not yet a live MCP server or T3 integration.

## T3 Code skill

The [t3-ci skill](skills/t3-ci/SKILL.md) tells agents to use T3 Code’s built-in PR watch instead of polling GitHub or setting timers. It works without the Blood server. It does not subscribe to standalone GitHub Actions runs.

## Run locally

Use Blood 0.0.28 and Bun 1.4.5. From this directory:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run verify
printf '##[error]src/item.ts:4:8: Missing property\n' | .local/digest
```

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

Only after the probe passes: build the durable Blood MCP event source, wire the generic adapter to stream/poll and the ScriptedAlchemy T3 workflow CLI, and test recovery against an isolated T3 home. No write-capable workflow is in scope for the pilot.
