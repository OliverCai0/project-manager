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

| Var                                        | Default                                  |                                                               |
| ------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------- |
| `PM_API_URL`                               | prod URL                                 |                                                               |
| `PM_RUNNER_TOKEN` / `PM_RUNNER_TOKEN_FILE` | `~/.config/project-manager/runner.token` | principal must be `runner:<name>`                             |
| `PM_RUNNER_NAME`                           | hostname                                 | must match the token's principal suffix by convention         |
| `PM_APP_KEYS`                              | `PM`                                     | apps this runner serves                                       |
| `PM_REPOS`                                 | —                                        | `PM=/path/to/checkout` (required for non-noop executors)      |
| `PM_EXECUTOR`                              | `noop`                                   | `noop` (smoke test, fails runs on purpose) · `claude` (PM-15) |
| `PM_MAX_CONCURRENT`                        | `1`                                      | parallel runs                                                 |
| `PM_POLL_INTERVAL_MS`                      | `30000`                                  |                                                               |
| `PM_KEEP_AWAKE`                            | `true`                                   | `caffeinate -i` only while a run is active (macOS)            |

## Claude executor (`PM_EXECUTOR=claude`)

Pipeline per run: fresh worktree on `agent/<ref>-<run>` from `origin/main` → `claude -p` headless (stream-json → run events) → commit → protected-path check → **runner-executed** `pnpm install && pnpm validate` → push → `gh pr create` → cleanup.

- **Subscription only:** `ANTHROPIC_*` env vars are stripped from the agent's environment, and a run is refused if the CLI reports any API-key source. Log in once with `claude` → `/login`.
- **Preflight:** before every claim the runner checks `claude auth status`. If the CLI is logged out it doesn't claim, so attempts aren't burned.
- **Tool allowlist:** file read/edit, `pnpm`, `node`, read-only and commit `git`, and the PM MCP tools. `git push`, `gh`, `curl`, `rm -rf` and `sudo` are denied; the runner pushes and opens PRs.
- **Secrets:** runner/API tokens and cloud credentials are stripped from every child process. The MCP config holding the agent token is written outside the worktree (0600) and deleted after the run.
- PRs are opened with your `gh` login for now (a GitHub App is tracked in PM-16).

## Run

```bash
pnpm --filter @pm/runner start            # foreground; Ctrl-C cancels in-flight runs cleanly
```

## Run as a background service (launchd)

```bash
REPO="$PWD"; sed -e "s#__REPO__#$REPO#g" -e "s#__HOME__#$HOME#g" \
  apps/runner/launchd/com.projectmanager.runner.plist > ~/Library/LaunchAgents/com.projectmanager.runner.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.projectmanager.runner.plist
tail -f ~/Library/Logs/pm-runner.log
# stop / uninstall:
launchctl bootout gui/$(id -u)/com.projectmanager.runner
```

`KeepAlive` restarts it if it crashes; API outages are handled inside the loop with exponential backoff (2s → 5 min).

## Stop everything (kill switch)

Pause from the UI (PM-24) or `PUT /api/v1/settings/pause {"paused":true}` as the owner. Runners stop claiming immediately, and in-flight runs are cancelled on their next heartbeat (≤30s) without consuming an attempt.
