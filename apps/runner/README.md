# @pm/runner

Daemon that turns ready issues into pull requests. It **pulls** work from the API over outbound HTTPS only, so nothing on this machine is exposed to the internet.

```
loop: heartbeat ─► (not paused, has capacity) claim ─► supervise run ─► finish ─► issue → in_review
supervise: heartbeat every 30s (5-min lease) · batch events · abort on lost lease / pause / shutdown
```

## Configure

1. Create a runner token (once) and store it privately. Never commit it; the repo is public:

   ```bash
   DATABASE_URL=... pnpm token:create --name macbook-runner --principal runner:macbook --scopes read,write \
     | tail -1 > ~/.config/project-manager/runner.token && chmod 600 ~/.config/project-manager/runner.token
   ```
2. Env vars (all optional except the token):

| Var                                        | Default                                        |                                                                                                    |
| ------------------------------------------ | ---------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `PM_API_URL`                               | prod URL                                       |                                                                                                    |
| `PM_RUNNER_TOKEN` / `PM_RUNNER_TOKEN_FILE` | `~/.config/project-manager/runner.token`       | principal must be `runner:<name>`                                                                  |
| `PM_RUNNER_NAME`                           | hostname                                       | must match the token's principal suffix by convention                                              |
| `PM_APP_KEYS`                              | `PM`                                           | apps this runner serves                                                                            |
| `PM_REPOS`                                 | —                                              | `PM=/path/to/checkout` (required for non-noop executors)                                           |
| `PM_EXECUTOR`                              | `noop`                                         | `noop` (smoke test, fails runs on purpose) · `claude` (PM-15)                                      |
| `PM_MAX_CONCURRENT`                        | `1`                                            | parallel runs                                                                                      |
| `PM_POLL_INTERVAL_MS`                      | `30000`                                        |                                                                                                    |
| `PM_KEEP_AWAKE`                            | `true`                                         | `caffeinate -i` only while a run is active (macOS)                                                 |
| `PM_AUTO_MERGE`                            | `false`                                        | squash-merge approved, low-risk, green-check PRs (PM-25)                                           |
| `PM_MIN_AVAILABLE_GB`                      | `4`                                            | don't claim new work below this much available memory (0 disables)                                 |
| `PM_MAX_OPEN_PRS`                          | `4`                                            | don't claim new work while ≥ this many agent PRs are open (PM-45, 0 disables)                      |
| `PM_PREVIEW_SWEEP_INTERVAL_MS`             | `900000` (15 min)                              | how often to sweep stale Vercel preview deployments (PM-45, 0 disables)                            |
| `PM_VERCEL_PROJECT`                        | `project-manager`                              | Vercel project whose previews are swept (empty disables the sweep)                                 |
| `PM_VERCEL_TEAM`                           | —                                              | Vercel team id/slug, if the project is team-scoped                                                 |
| `PM_SELF_UPDATE_INTERVAL_MS`               | `900000` (15 min)                              | how often to check origin for runner changes while idle (PM-43, 0 disables)                        |
| `PM_PR_KEEPER_INTERVAL_MS`                 | `600000` (10 min)                              | how often to update/resolve-conflicts/merge open agent PRs between coding runs (PM-62, 0 disables) |
| `PM_CLAUDE_OAUTH_TOKEN_FILE`               | `~/.config/project-manager/claude-oauth.token` | long-lived Claude subscription token fallback, mode must be `0600` (PM-54)                         |
| `PM_DIRECTOR_INTERVAL_MS`                  | `7200000` (2h)                                 | how often the director/planner tick runs (PM-27, 0 disables)                                       |
| `PM_DIRECTOR_MAX_NEW_ISSUES`               | `3`                                            | hard cap on new issues created per director run                                                    |
| `PM_DIRECTOR_EPIC_REF`                     | —                                              | MVP epic ref the daily digest is posted to (default: the open issue labeled `epic`)                |
| `PM_CLOUD_MODE`                            | `false`                                        | cloud runner (PM-60): pull secrets from SSM at boot, idle-poweroff, dedicated git identity         |
| `PM_IDLE_SHUTDOWN_MINUTES`                 | `30`                                           | power the box off after this many idle minutes in cloud mode (PM-60, 0 disables)                   |
| `PM_GITHUB_IDENTITY`                       | —                                              | login of the dedicated limited GitHub identity that pushes PRs (PM-16); empty = owner's gh login   |
| `PM_SSM_RUNNER_TOKEN_PARAM`                | —                                              | SSM param → `runner.token` (0600). Likewise `PM_SSM_CLAUDE_OAUTH_PARAM`, `_AGENT_TOKEN_`,          |
|                                            |                                                | `_CHAT_MCP_TOKEN_`, `_GIT_PUSH_TOKEN_PARAM`. Empty names are skipped.                              |
| `PM_POWEROFF_CMD`                          | `sudo shutdown -h now`                         | command the idle poweroff runs (cloud mode)                                                        |

## Claude executor (`PM_EXECUTOR=claude`)

Pipeline per run: fresh worktree on `agent/<ref>-<run>` from `origin/main` → `claude -p` headless (stream-json → run events) → commit → protected-path check → **runner-executed** `pnpm install && pnpm validate` → push → `gh pr create` → **reviewer gate (PM-26)** → cleanup.

- **Subscription only:** `ANTHROPIC_*` env vars are stripped from the agent's environment, and a run is refused if the CLI reports any API-key source. Log in once with `claude` → `/login`.
- **Preflight:** before every claim the runner checks `claude auth status`. If the CLI is logged out (and no long-lived token below picks up the slack) it doesn't claim, so attempts aren't burned.
- **Tool allowlist:** file read/edit, `pnpm`, `node`, read-only and commit `git`, and the PM MCP tools. `git push`, `gh`, `curl`, `rm -rf` and `sudo` are denied; the runner pushes and opens PRs.
- **Secrets:** runner/API tokens and cloud credentials are stripped from every child process. The MCP config holding the agent token is written outside the worktree (0600) and deleted after the run.

### Long-lived Claude auth (PM-54)

The interactive CLI login (`claude` → `/login`) is keychain-backed and can be logged out by a macOS update, a `claude` version bump, or an accidental sign-out — silently stalling the runner until a human notices. A subscription OAuth token from `claude setup-token` survives all of that. Setup:

1. `claude setup-token` and copy the printed token (starts `sk-ant-oat-...`).
2. **Preferred — macOS Keychain:**

   ```bash
   security add-generic-password -a "$USER" -s pm-runner-claude-oauth-token -w '<token>' -U
   ```
3. **Or — token file** (only if you skip step 2):

   ```bash
   mkdir -p ~/.config/project-manager
   echo '<token>' > ~/.config/project-manager/claude-oauth.token && chmod 600 $_
   ```
4. Restart the runner (or `launchctl kickstart -k`). Preflight now passes even if the interactive login is logged out.
5. To rotate, repeat step 1–2/3 — the newest value wins, keychain first.

The token is read fresh on every preflight/run, passed to the agent's child process as `CLAUDE_CODE_OAUTH_TOKEN`, and never logged, written to a worktree, or included in a run event. A token file with any mode other than `0600` is refused with an explicit preflight problem; an expired/invalid token (keychain or file) is reported as "token expired/invalid — run `claude setup-token`" instead of the generic "not logged in" message. `ANTHROPIC_*` stripping and the API-key-source refusal above still apply regardless of which auth path is used.

- PRs are opened with your `gh` login for now (a GitHub App is tracked in PM-16).

### Reviewer gate (PM-26)

After the PR opens, a **separate, read-only Claude Code run** (different prompt, no edit/commit/push/script tools) reviews the diff against the issue's acceptance criteria, verifies the claimed test evidence, and re-checks protected paths. Its verdict — with a per-criterion pass/fail line — is posted as a PR comment and an issue comment.

- **Approve**: the run succeeds (issue → `in_review`), then the auto-merge gate (PM-25) takes over — see below. Auto-merge never happens without an explicit reviewer approval.
- **Request changes**: the run is reported failed, so the API sends the issue back to `todo` and increments its attempt count; the feedback comment is included in the next attempt's prompt.
- **Review failure** (CLI error, no verdict): not an approval — the issue stays `in_review` for a human, and the PR is left unmerged.

### Auto-merge gate (PM-25)

With `PM_AUTO_MERGE=true`, a reviewer-approved PR is squash-merged only when **all** of these deterministic conditions hold (`src/workspace/risk.ts`):

- the issue's `riskLevel` is `low`, and
- no file touches migrations, the DB schema, `tests/critical`, `.github`/`.githooks`, auth/credential code, dependency manifests (`package.json`, `pnpm-lock.yaml`, …), tooling config or `.env*`, and
- the diff is small (≤ 400 changed lines, ≤ 20 files), and
- `gh pr checks --watch` reports every check green.

Then: `gh pr merge --squash` → production smoke check (poll `<PM_API_URL>/api/v1/health` after `PM_SMOKE_DELAY_MS`, default 3 min, for `PM_SMOKE_ATTEMPTS` tries) → issue → `done`. A smoke failure opens an **automatic revert PR** (`git revert` of the squash commit) and keeps the issue `in_review`. Any skipped or failed step is explained in a comment on both the PR and the issue.

## Resource limits (PM-31)

A run used to fan out into parallel `tsc`, vitest workers on every core (each booting PGlite), a Next build and Next + Chromium for E2E, several times per run, which pushed a 24 GB Mac deep into swap. Now:

- Every agent and validation subprocess gets `TURBO_CONCURRENCY=2`, `VITEST_MAX_WORKERS=2` and `NODE_OPTIONS=--max-old-space-size=3072`. The root `typecheck`/`test`/`build` scripts and all vitest configs honour these. Measured: an uncached `pnpm validate` takes about 20s and peaks at about 2 GB extra.
- Agents run targeted package tests while iterating and the full `pnpm validate` once. `pnpm test:critical`, Playwright, dev servers and docker are denied, because CI and the preview deployment run them.
- The runner doesn't claim new work while available memory (`vm_stat`) is below `PM_MIN_AVAILABLE_GB`.
- Run it from a dedicated checkout of `origin/main` (e.g. `git worktree add --detach ~/.pm-runner/runner-main origin/main`) so service restarts never pick up whatever branch your main checkout is on.

## Preview hygiene (PM-45)

Vercel's Hobby plan keeps preview deployments forever, and each preview holds a Neon branch
(the Vercel-managed Neon integration only frees the branch when the deployment is deleted).
Previews of merged/closed PRs once exhausted the Neon branch cap, so new previews failed with
"Resource provisioning failed" and the required **Preview critical tests** check sat pending on
every PR (the preview workflow only fires on deployment _success_). Three defenses, all in the
runner (`src/preview-sweep.ts`):

- **Sweep** (every `PM_PREVIEW_SWEEP_INTERVAL_MS`): deletes preview deployments whose git branch
  has no open PR and that are older than 1 hour. Production deployments (and anything whose
  target isn't `preview`) are never touched. Every deletion is logged. Auth: `VERCEL_TOKEN` or
  the Vercel CLI's stored login (`vercel login` once on this machine).
- **Errored previews surface as a red check**: when the newest preview deployment for an open
  PR's head commit is in `ERROR` state, the sweep posts a failing "Preview critical tests"
  commit status with Vercel's error message, so the PR shows an actionable failure instead of an
  eternally pending check.
- **Open-PR cap**: the runner doesn't claim new work while `PM_MAX_OPEN_PRS` (default 4) or more
  agent PRs (branches `agent/…`) are open, so a review backlog can't silently consume preview /
  Neon capacity. Logged once when the cap engages; claiming resumes as the backlog drains.

## Director/planner (PM-27)

An isolated loop, like chat and the preview sweep, so a slow planning call never delays
heartbeats or claims. Every `PM_DIRECTOR_INTERVAL_MS` (default 2h), per app:

1. Fetches the current board (`listIssues`) and recent runs (`listRuns`).
2. Asks Claude to propose next issues and re-prioritizations (`src/llm/director-plan.ts`) over
   the same **read-only** PM MCP token used by chat (`PM_CHAT_MCP_TOKEN`) — the model reads
   `docs/product/vision.md` and `docs/product/roadmap.md` itself via `mcp__pm__get_doc` and can
   never write anything directly.
3. Applies the result deterministically (`src/director.ts`): drops any proposed issue whose title
   already matches an existing one in any state, caps new issues at `PM_DIRECTOR_MAX_NEW_ISSUES`
   regardless of how many the model proposed, creates the survivors and resolves their free-text
   dependencies, then applies the re-prioritizations for issues that still exist.
4. Computes a digest (shipped/blocked/needs-owner) purely from the board and recent run history
   — never from the model — and posts it as a comment on the MVP epic (`PM_DIRECTOR_EPIC_REF`, or
   the open issue labeled `epic`), at most once per UTC day.

## PR keeper (PM-62)

The runner only tries to merge a PR once, right when its own run opens it. When another PR
merges first, an older open PR used to go BEHIND or CONFLICTING and sit there forever — counting
against `PM_MAX_OPEN_PRS` and blocking new work while the owner is away. An isolated loop (like
the preview sweep above, same shape), `src/pr-keeper.ts`, revisits every open PR whose head
branch is `agent/*` every `PM_PR_KEEPER_INTERVAL_MS` (default 10 min, 0 disables) — but **only
between coding runs** (it skips a tick entirely while `isCodingRunActive()` reports a run is in
flight, PM-40), so it never competes for memory:

- **BEHIND, no conflicts**: `gh pr update-branch`, so CI re-runs against the new base.
- **CONFLICTING**: `git merge origin/main` in a fresh worktree on the PR branch. If that itself
  produces conflicts, a focused Claude agent resolves them — same tool policy as a normal run
  (`executors/claude-conflict.ts` reuses claude.ts's `ALLOWED_TOOLS`/`DISALLOWED_TOOLS`). Success
  is verified independently of what the agent reports: no conflict markers left in the conflicting
  files, and no file touched outside that set. The same protected-path check and validation ladder
  as a normal run follow, then the merge commit is pushed — plain `git push`, never `--force`.
  Max 2 resolution attempts per PR head (keyed by head sha); after that the keeper gives up,
  comments the conflicting files on the PR, and labels the issue `needs-owner` (PM-55 alerts on
  that label).
- **Green, reviewer-approved, deterministically low-risk**: squash-merged with
  `--match-head-commit` (so a push landing between the check and the merge can't silently merge
  the wrong commit), then the issue moves to `done`. Exactly the PM-25 gate (`classifyRisk`) —
  medium/high-risk PRs are never merged. Approval is re-checked every tick by reusing the PM-26
  reviewer's PR comment marker (`"Reviewer verdict: APPROVED ✅"`) rather than a separate
  persisted flag — the latest verdict comment always wins.

## Self-update (PM-43)

The pinned checkout this daemon runs from (see "Run as a background service" below) used to need
a human to pull merged runner changes by hand — `git checkout origin/main && pnpm install &&
launchctl kickstart -k`, timed around in-flight runs so a checkout swap never corrupts a worktree
mid-run. Now the runner does this itself, at most every `PM_SELF_UPDATE_INTERVAL_MS` (default 15
min, 0 disables), but only while idle (`src/self-update.ts`):

- **Only when no run is in flight** — checked at the top of every loop iteration, the same place
  the other preflight gates run.
- `git fetch origin main`; if the remote hasn't moved, or the diff doesn't touch `apps/runner/`,
  `packages/sdk/`, `packages/shared/` or the lockfile, nothing happens.
- Otherwise: `git checkout --detach <new commit>` → `pnpm install --frozen-lockfile` → the
  runner's own unit tests (`pnpm --filter @pm/runner test`), resource-limited like every other
  subprocess (PM-31). **Both must pass.**
- On success, the process exits with code `75` so `KeepAlive` restarts it onto the new code. On
  any failure (fetch, install or test), the checkout is reset back to the commit it started from
  and the reason is logged (`self-update: ... failed, staying on <sha>`) instead of silently
  claiming work on code that doesn't even install.

## Remote controls (PM-57)

The owner's web UI can drive the runner without inbound access to the Mac: controls are delivered
one at a time via the heartbeat response and applied on the runner's next request.

- **Drain** — stop claiming new work, but let whatever's running finish. Reported as `draining` in
  every heartbeat response, so it survives a restart (the server, not the process, is
  authoritative).
- **Resume** — the opposite of drain.
- **Restart** — once idle, exit with the same code (`75`) as a self-update, so `KeepAlive` relaunches
  the daemon. Never interrupts an in-flight run.
- **Update now** — force the PM-43 self-update check immediately, bypassing
  `PM_SELF_UPDATE_INTERVAL_MS`; still only applies while idle.

Each command is acknowledged on the next heartbeat after it's received (so the UI can show it as
done) before the runner acts on it. The last ~50 structured runner events (command issued/acked,
gate problems) are shown in the UI with secret-pattern values redacted server-side; raw stdout is
never sent.

## Run

```bash
pnpm --filter @pm/runner start            # foreground; Ctrl-C cancels in-flight runs cleanly
```

## Run as a background service (launchd)

```bash
REPO="$HOME/.pm-runner/runner-main"; NODE_BIN="$(dirname "$(command -v node)")"
sed -e "s#__REPO__#$REPO#g" -e "s#__HOME__#$HOME#g" -e "s#__NODE_BIN__#$NODE_BIN#g" \
  apps/runner/launchd/com.projectmanager.runner.plist > ~/Library/LaunchAgents/com.projectmanager.runner.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.projectmanager.runner.plist
tail -f ~/Library/Logs/pm-runner.log
# stop / uninstall:
launchctl bootout gui/$(id -u)/com.projectmanager.runner
```

`KeepAlive` restarts it on any exit — crash, clean shutdown, or exit code `75` (self-update, PM-43, above). API outages are handled inside the loop with exponential backoff (2s → 5 min).

The first time the service runs `claude`, macOS may show a Keychain dialog ("claude wants to use … Claude Code-credentials"). Click **Always Allow**. Until then the preflight times out after 20s and the runner doesn't claim work.

## Cloud runner (AWS, PM-60)

The same daemon runs on a clean Linux box (an EC2 instance, GPU or not) with `PM_CLOUD_MODE=true`.
**This phase is BUILD ONLY — no AWS resources are created here; everything is tested locally and
in CI inside a container.** Three parts, all under `apps/runner/aws/` and `src/{secrets,cloud-boot,idle-poweroff}.ts`:

- **Bootstrap** (`aws/bootstrap.sh`): brings a bare box up to "can run the runner" — Node, pnpm,
  Playwright system deps, gitleaks, the Claude CLI, optionally Ollama + a model on GPU types —
  then does a **fresh clone** of the repo. It installs **no secrets**. Every step is guarded by a
  presence check, so it is **idempotent** (safe to re-run on every boot / incremental AMI bakes).
  Proven idempotent in CI by `src/bootstrap.test.ts` (runs the real script against fake package
  managers — no AWS, no sudo), and end-to-end on a bare `ubuntu:24.04` by
  `aws/Dockerfile.bootstrap-test` (`docker build -f apps/runner/aws/Dockerfile.bootstrap-test .`).

- **Secrets from SSM** (`src/secrets.ts`, `src/cloud-boot.ts`): the runner token and the Claude
  OAuth token are **never baked into the image**. At boot the daemon fetches them (plus the agent,
  chat-MCP and git-push tokens) from AWS SSM Parameter Store and writes each to a **0600 file under
  `~/.config/project-manager`** — exactly where config.ts already looks. SSM sits behind the
  `SecretProvider` interface, so tests use `fakeSecretProvider` and never touch AWS. Invariant
  (tested): no secret is written anywhere but a 0600 file under the runner's home, and no secret
  value is ever logged.

- **Dedicated GitHub identity** (PM-16): PRs are pushed by a dedicated, limited identity
  (fine-grained token or GitHub App installation token in `PM_SSM_GIT_PUSH_TOKEN_PARAM`), not the
  owner's login. Configurable now via `PM_GITHUB_IDENTITY`; **the owner creates the identity and
  provisions the token later** — until then the runner falls back to the existing `gh` login. At
  boot the token authenticates `gh` (`gh auth login --with-token`, token on stdin, never logged)
  and `gh auth setup-git`, so every push/PR uses the bot.

- **Idle auto-poweroff** (`src/idle-poweroff.ts`): after `PM_IDLE_SHUTDOWN_MINUTES` (default 30)
  with no run in flight, the box powers itself off (`PM_POWEROFF_CMD`, default `sudo shutdown -h
  now`), so an idle GPU instance isn't billed; the control plane starts a fresh one when work
  returns. A run in flight always resets the timer. Unit-tested with a fake clock.

The runner **registers under its own name** via `PM_RUNNER_NAME` (set it per instance, e.g.
`aws-gpu-1`); its token's principal must be `runner:<that name>`.

On Linux the daemon runs under systemd (`aws/pm-runner.service`, the counterpart to the macOS
launchd plist); `Restart=always` + `SuccessExitStatus=75` relaunch it after a crash, clean
shutdown, or a self-update restart (PM-43).

## Stop everything (kill switch)

Pause from the UI (PM-24) or `PUT /api/v1/settings/pause {"paused":true}` as the owner. Runners stop claiming immediately, and in-flight runs are cancelled on their next heartbeat (≤30s) without consuming an attempt.
