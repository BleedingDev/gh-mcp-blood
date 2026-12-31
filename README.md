# gh-mcp-blood

Get notified when a GitHub Actions job fails, before the rest of the workflow finishes. Inspect one job or group matching diagnostics across shards. The server, MCP client, T3 bridge, log extractor, demo and tests are written in Blood and build into one native program.

## Run the demo

Use [Blood](https://github.com/anomalyco/blood) 0.0.28. From this checkout:

```sh
blood run -- demo
```

The demo starts a real HTTP server on a temporary loopback port, subscribes over MCP, and sends signed sample webhooks. It uses sample log bytes instead of contacting GitHub. It exits after verifying the push stream, the grouped result and cursor replay. Expect this last line:

```text
PASS: Missing property · jobs 12, 34 · one fingerprint · three replayed events
```

Build once to use the commands below:

```sh
umask 077
mkdir -p .local
blood build -o .local/gh-mcp-blood
.local/gh-mcp-blood demo
```

## Try it interactively

In one terminal, set `GH_MCP_BLOOD_TOKEN` to a random secret and run:

```sh
.local/gh-mcp-blood playground
```

In another terminal, **use the same token** and run:

```sh
.local/gh-mcp-blood listen
```

After the listener subscribes, press Enter twice in the playground. Type `done` to finish the attempt, then press Enter for the first job of a rerun. Type `quit` to discard the in-memory data. The listener prints one JSON record per change. It never queries GitHub.

An MCP client can also connect to `http://127.0.0.1:8787/mcp` with `Authorization: Bearer <GH_MCP_BLOOD_TOKEN>`. Subscribe to `github.ci.attempt_changed` with empty arguments. Try these read-only tools after the first failure:

| Tool | Playground arguments |
| --- | --- |
| `github_get_run_failures` | `{"repo":"demo/project","runId":123,"runAttempt":1}` |
| `github_get_job_error` | `{"repo":"demo/project","jobId":1}` |
| `github_ci_snapshot` | `{}` |

## Connect GitHub

Stop the playground first. Set these variables in the server process, not in the repository:

| Variable | Value |
| --- | --- |
| `GH_REPOSITORY` | Exact owner and repository, such as `owner/project` |
| `GH_REPOSITORY_ID` | Numeric repository ID |
| `GH_BRANCH` | Exact head branch, such as `main` |
| `GH_ACTIONS_READ_TOKEN` | Token with Actions read access for that repository |
| `GITHUB_WEBHOOK_SECRET` | Random secret shared only with the webhook |
| `GH_MCP_BLOOD_TOKEN` | Separate random token shared with local MCP clients |
| `PORT` | Optional, defaults to `8787` |

```sh
umask 077
.local/gh-mcp-blood serve
```

1. Forward **only** `POST /github` through an HTTPS reverse proxy to `http://127.0.0.1:8787/github`. Preserve the raw body and GitHub headers. Keep `/mcp` private. Blood's TLS and crypto libraries are pre-alpha and unaudited.
2. Add a JSON webhook for **Workflow jobs** and **Workflow runs** using the shared webhook secret. Verify that the signed ping returns HTTP 200.
3. Run `listen` in a separate terminal with the MCP token and port. Trigger a workflow on the configured branch. Use the actual repository, run ID and attempt for tool calls.

The server checks the signature before parsing and limits bodies to 2 MiB. It persists failed jobs before acknowledging delivery. Four workers fetch logs outside the request handler. A failed fetch, expired token or oversized log yields `unavailable`. A log without recognized findings yields `unknown`. Neither means the job passed. The server does not renew tokens.

Events contain IDs, counts, revision, head SHA and completion state, not log excerpts. A terminal event reports the run conclusion. Read the latest manifest when a later revision arrives. Treat all diagnostics as sensitive, untrusted text.

The server uses `.local/monitor.sqlite` for one repository and branch. It retains the latest 10,000 revisions for MCP Events replay and keeps job digests and receipts separately. It does not store raw logs. Start with a new working directory for another target. The native databases are separate from earlier versions.

## Use T3 Code

The [t3-ci skill](skills/t3-ci/SKILL.md) tells agents to use T3's PR watch instead of timers. Add the local MCP endpoint and bearer header to T3 for forensic tools. Registering tools alone does not wake a thread.

For workflow delivery, set `T3_WORKFLOW` to an **existing** workflow in your T3 installation and run `.local/gh-mcp-blood bridge`. Only this command requires the `t3` CLI. No workflow is installed or loaded into the T3 server by this project.

- The bridge starts once per failed attempt with `--key <repositoryId>:<runId>:<attempt>`. Both `key` and `reference` in the input contain this key.
- It signals that channel with `{"revision":1,"terminal":false}` and a stable signal ID per revision. Signal acceptance does not prove the workflow applied the change.
- Use one bridge per `.local/bridge.sqlite`. Restart after a disconnect or CLI failure to resume pending work. A cursor gap stops delivery. Reconcile missed attempts before starting a fresh database.

The ScriptedAlchemy T3 build `0.1.19-nightly.20261230.662` reported `Duration_namespaceObject is not defined` while loading workflows. Check your installation before using `bridge`. No other command needs the workflow loader.

## Verify and measure

```sh
blood check
blood lint
blood test
printf '##[error]src/item.ts:4:8: Missing property\n' | .local/gh-mcp-blood digest
```

`digest` reads up to 25 MiB, examines up to 8 KiB per line, and writes at most 4,096 bytes including the newline. It scans the bounded log, not just its tail. It does not isolate a failing step or fetch annotations. Filtering does not guarantee secret removal.

`replay DIR` verifies the frozen nine-run regression corpus against the manifest and log hashes, checks the job census and compares labeled diagnostics and fingerprint groups. It prints counts and byte totals, never private findings. The corpus is not distributed with this repository.

`probe --receive-only` runs a separate timing study. Use the server variables above except `GH_MCP_BLOOD_TOKEN`, and add numeric `GH_WORKFLOW_ID`. Only same-repository manual dispatches of that workflow qualify for log retrieval. The probe records IDs, SHA, timestamps and outcomes in `.local/timing.sqlite`, not logs or digests. It does not expose MCP or create a webhook.

`score FILE` compares that database to an independent JSON array of expected failures with numeric `run`, `attempt`, `job`, `completed` (epoch milliseconds) and string `head` (full SHA). Missing candidates count as infinite latency. The timing gate requires zero missing deliveries and p95 below 12 seconds. This measures candidate availability, not diagnostic accuracy or end-to-end notification time.
