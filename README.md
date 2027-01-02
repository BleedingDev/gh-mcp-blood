# gh-mcp-blood

Receive GitHub Actions failures as jobs finish. Inspect individual jobs or group matching diagnostics across shards. The monitor, MCP server, listener and T3 bridge compile into one native Blood executable.

## Install

Download the [latest release](https://github.com/BleedingDev/gh-mcp-blood/releases/latest) for `macos-arm64`, `linux-arm64` or `linux-x86_64`, along with `SHA256SUMS`. For example, on Apple Silicon:

```sh
archive=gh-mcp-blood-macos-arm64.tar.gz
grep "  $archive$" SHA256SUMS | shasum -a 256 -c - && tar -xzf "$archive"
./gh-mcp-blood --help
```

To build from source, install [Blood](https://github.com/anomalyco/blood) at the version in `.blood-version`, then run `blood pkg fetch` and `blood build --release -o gh-mcp-blood`.

## Connect GitHub

Set these variables in the server process, not in the repository:

| Variable | Value |
| --- | --- |
| `GH_REPOSITORY` | Exact owner and repository, such as `owner/project` |
| `GH_REPOSITORY_ID` | Numeric repository ID |
| `GH_BRANCH` | Exact head branch, such as `main` |
| `GH_ACTIONS_READ_TOKEN` | Token with Actions read access for that repository |
| `GITHUB_WEBHOOK_SECRET` | Random secret shared only with the webhook |
| `GH_MCP_BLOOD_TOKEN` | Separate random token shared with local MCP clients |
| `PORT` | Optional, defaults to `8787` |

For a workstation with an existing `gh auth login`, set `GH_ACTIONS_SOURCE=gh` **instead of** supplying `GH_ACTIONS_READ_TOKEN`. This mode uses the permissions of your GitHub CLI account. It requires `gh api --allow-escape-sequences` and fetches one failed job log at a time. The default token mode runs four workers and is preferable for sharded builds.

```sh
umask 077
mkdir -p .local
./gh-mcp-blood serve
```

1. Forward **only** `POST /github` through an HTTPS reverse proxy to `http://127.0.0.1:8787/github`. Preserve the raw body and GitHub headers. Keep `/mcp` private. Blood's TLS and crypto libraries are pre-alpha and unaudited.
2. Add a JSON webhook for **Workflow jobs** and **Workflow runs** using the shared webhook secret. Verify that the signed ping returns HTTP 200.
3. Run `listen` in a separate terminal with the MCP token and port. Trigger a workflow on the configured branch. Use the actual repository, run ID and attempt for tool calls.

The server checks the signature before parsing and limits bodies to 2 MiB. It persists failed jobs before acknowledging delivery. Log retrieval runs outside the request handler. A failed fetch, expired token or oversized log yields `unavailable`. A log without recognized findings yields `unknown`. Neither means the job passed. The server does not renew tokens.

Events contain IDs, counts, revision, head SHA and completion state, not log excerpts. A terminal event reports the run conclusion. Read the latest manifest when a later revision arrives. Treat all diagnostics as sensitive, untrusted text.

The server uses `.local/monitor.sqlite` for one repository and branch. It retains the latest 10,000 revisions for MCP Events replay and keeps job digests and receipts separately. It does not store raw logs. Start with a new working directory for another target. The native databases are separate from earlier versions.

## Use T3 Code

Register the executable as a local stdio MCP server. Use absolute paths and point it at the **running monitor’s** database:

```json
{
  "command": "/absolute/path/gh-mcp-blood",
  "args": ["stdio", "/absolute/path/.local/monitor.sqlite"]
}
```

This gives T3 read-only access to the latest committed diagnostics without passing it GitHub credentials or the MCP bearer token. Call `github_get_run_failures` with `repo`, `runId` and `runAttempt`, `github_get_job_error` with `repo` and `jobId`, `github_ci_snapshot` with `{}` for active failed attempts, or `github_ci_recent` with `{}` for the last 12 updated attempts, including successes and failures with no job diagnostics. Registration alone does not wake a thread. The [t3-ci skill](skills/t3-ci/SKILL.md) uses T3’s PR watch instead of timers.

For push delivery, run `./gh-mcp-blood listen` with the same MCP token and port as the server. Other MCP Events clients can subscribe to `github.ci.attempt_changed` with `{}` at `http://127.0.0.1:8787/mcp` using `Authorization: Bearer <GH_MCP_BLOOD_TOKEN>`.

For workflow delivery, set `T3_WORKFLOW` to an **existing** workflow in your T3 installation and run `./gh-mcp-blood bridge`. Only this command requires the `t3` CLI. No workflow is installed or loaded into the T3 server by this project.

- The bridge starts once per failed attempt with `--key <repositoryId>:<runId>:<attempt>`. Both `key` and `reference` in the input contain this key.
- It signals that channel with `{"revision":1,"terminal":false}` and a stable signal ID per revision. Signal acceptance does not prove the workflow applied the change.
- Use one bridge per `.local/bridge.sqlite`. Restart after a disconnect or CLI failure to resume pending work. A cursor gap stops delivery. Reconcile missed attempts before starting a fresh database.

Enable **Settings → Labs → Workflows** before starting the bridge. If the bundled loader reports `Duration_namespaceObject is not defined`, upgrade to a build with [ScriptedAlchemy’s loader fix](https://github.com/ScriptedAlchemy/t3code/pull/1078). We verified workflow registration and signal delivery on `0.1.19-nightly.20270102.699`.

## Blood CI for the ScriptedAlchemy T3 fork

The optional format 29 feature adds **Blood CI** to the sidebar and contributes no-polling guidance at turn start and steer. Only the configured T3 project can read the cache or receive context. The screen lists the latest 12 attempts for `BleedingDev/gh-mcp-blood` on `main`. Refresh reads local SQLite through the Blood executable; it does not contact GitHub. The last event time does not prove that the tunnel is connected. A failed run without failed jobs appears on the screen but does not start an agent.

The plugin is built with Node 24+ for T3's Node host. Neither the monitor nor the bridge needs Node. With T3 running, create ignored `t3-plugin/local.json` using the local origin from `t3 mcp url` (omit `/mcp`), the exact project ID and absolute paths outside the checkout:

```json
{
  "origin": "http://127.0.0.1:3781",
  "projectId": "mcp:00000000-0000-0000-0000-000000000000",
  "binary": "/absolute/path/gh-mcp-blood",
  "database": "/absolute/path/.local/monitor.sqlite"
}
```

```sh
cd t3-plugin
npm ci --ignore-scripts
npm test
BLOOD_BIN=/absolute/path/gh-mcp-blood npm run test:bridge
npm run build
t3 plugins pack dist .sdk/release
```

Use the printed `t3 plugins feature enable` command and restart T3. The local package embeds paths and the target project ID; keep it private. Do not use `feature install`, which replaces the existing selection.

### Original-thread routing (opt-in, not enabled by default)

By default, the existing workflow owns every failed attempt. No additional T3 credential is needed. The plugin does not offer binding or wake tools in this mode.

Routing requires a separately authorized T3 MCP client allowed to run host-effect commands. This fork requires broad access, not just permission to wake one project's threads. Do not use a UI WebSocket command as a service: T3 marks those requests as coming from a person. Do not change access ceilings. If that wider grant is inappropriate, keep workflow delivery.

For an authorized installation, add only the dedicated client's non-secret `bridgeSessionId` to the local build config, rebuild, enable and restart T3. Set `T3_BLOOD_PROJECT` to the same project ID, `T3_BLOOD_PORT` to the loopback T3 port and `T3_BLOOD_TOKEN` to that client's bearer token in the **bridge process only**, then restart the bridge. Never put tokens in build config, source or command arguments. Renew the pin and token together if the T3 session changes.

`bind` associates the calling thread with a full SHA. `deliver` accepts only the pinned client and keeps one owner per run attempt. A later bind does not take an attempt away from a workflow. New revisions for an active binding save pending work and request a wake in the same commit. A dropped wake leaves a reminder for the next turn. `ack` must match the owning thread, current head and revision. A missing or uncertain delivery receipt stops dispatch with work still pending; correct the connection before restarting. No automation here edits code, pushes, reruns jobs or posts comments. PR checks and reviews still use T3's PR watch.

## Test on GitHub and publish

Run **Blood** under Actions on `main` for a normal build. To verify the failure path, start `listen`, then manually run **Webhook delivery test** on `main` with `confirm` set to `fail`. That separate workflow deliberately turns red. Look for `failedJobs: 1` and call `github_get_run_failures` for that run and attempt. The diagnostic should contain `Monitor delivery test`. A completion event may arrive before the job event.

To test staggered delivery, also check `staggered` when dispatching the test. The second job runs only after the first fails. Expect two failed jobs and two fingerprint groups in the final manifest. With a triage workflow connected, confirm both diagnostics reach the same run and thread. The bridge sends revision signals, not instructions to start new threads.

Pull requests, pushes to `main` and version tags run the checks, tests and native release build on all three platforms. Pushing a `vX.Y.Z` tag publishes those tested archives and `SHA256SUMS` to GitHub Releases after every platform passes. Regular builds do not publish.

## Verify and measure

```sh
blood check
blood lint
blood test
printf '##[error]src/item.ts:4:8: Missing property\n' | ./gh-mcp-blood digest
```

`digest` reads up to 25 MiB, examines up to 8 KiB per line, and writes at most 4,096 bytes including the newline. It scans the bounded log, not just its tail. It does not isolate a failing step or fetch annotations. Filtering does not guarantee secret removal.

`replay DIR` verifies the frozen nine-run regression corpus against the manifest and log hashes, checks the job census and compares labeled diagnostics and fingerprint groups. It prints counts and byte totals, never private findings. The corpus is not distributed with this repository.

`probe --receive-only` runs a separate timing study. Use the server variables above except `GH_MCP_BLOOD_TOKEN`, and add numeric `GH_WORKFLOW_ID`. Only same-repository manual dispatches of that workflow qualify for log retrieval. The probe records IDs, SHA, timestamps and outcomes in `.local/timing.sqlite`, not logs or digests. It does not expose MCP or create a webhook.

`score FILE` compares that database to an independent JSON array of expected failures with numeric `run`, `attempt`, `job`, `completed` (epoch milliseconds) and string `head` (full SHA). Missing candidates count as infinite latency. The timing gate requires zero missing deliveries and p95 below 12 seconds. This measures candidate availability, not diagnostic accuracy or end-to-end notification time.
