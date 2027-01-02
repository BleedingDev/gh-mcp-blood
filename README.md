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

This gives T3 read-only access to the latest committed diagnostics without passing it GitHub credentials or the MCP bearer token. Call `github_get_run_failures` with `repo`, `runId` and `runAttempt`, `github_get_job_error` with `repo` and `jobId`, or `github_ci_snapshot` with `{}` for active failed attempts. Registration alone does not wake a thread. The [t3-ci skill](skills/t3-ci/SKILL.md) uses T3’s PR watch instead of timers.

For push delivery, run `./gh-mcp-blood listen` with the same MCP token and port as the server. Other MCP Events clients can subscribe to `github.ci.attempt_changed` with `{}` at `http://127.0.0.1:8787/mcp` using `Authorization: Bearer <GH_MCP_BLOOD_TOKEN>`.

For workflow delivery, set `T3_WORKFLOW` to an **existing** workflow in your T3 installation and run `./gh-mcp-blood bridge`. Only this command requires the `t3` CLI. No workflow is installed or loaded into the T3 server by this project.

- The bridge starts once per failed attempt with `--key <repositoryId>:<runId>:<attempt>`. Both `key` and `reference` in the input contain this key.
- It signals that channel with `{"revision":1,"terminal":false}` and a stable signal ID per revision. Signal acceptance does not prove the workflow applied the change.
- Use one bridge per `.local/bridge.sqlite`. Restart after a disconnect or CLI failure to resume pending work. A cursor gap stops delivery. Reconcile missed attempts before starting a fresh database.

Enable **Settings → Labs → Workflows** before starting the bridge. If the bundled loader reports `Duration_namespaceObject is not defined`, upgrade to a build with [ScriptedAlchemy’s loader fix](https://github.com/ScriptedAlchemy/t3code/pull/1078). We verified workflow registration and signal delivery on `0.1.19-nightly.20270102.699`.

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
