#!/usr/bin/env bash
# Project Manager cloud-runner bootstrap (PM-60).
#
# Brings a clean Linux box up to a state where `pnpm --filter @pm/runner start` can run: Node,
# pnpm, Playwright system deps, gitleaks, the Claude CLI, and (optionally, for GPU instances)
# Ollama + a local model. It then does a FRESH CLONE of the repo. It installs NO secrets — the
# runner pulls its tokens from SSM at boot (see src/cloud-boot.ts).
#
# Idempotent: every step is guarded by a presence check, so re-running it (e.g. on every boot,
# or when baking an AMI incrementally) changes nothing once the box is provisioned. Tested in CI
# in a container, with no AWS, by src/bootstrap.test.ts (which stubs the package managers).
#
# Overridable knobs (used by the test to avoid real installs; sensible defaults in production):
#   PM_BOOTSTRAP_SUDO        command used for privileged steps (default "sudo"; set "" for root)
#   PM_BOOTSTRAP_APT_GET     apt-get command (default "apt-get")
#   PM_BOOTSTRAP_GITLEAKS_DIR   where the gitleaks binary is installed (default /usr/local/bin)
#   PM_BOOTSTRAP_NODE_MAJOR  required Node major version (default 24)
#   PM_BOOTSTRAP_GITLEAKS_VERSION  gitleaks release to fetch (default 8.30.1)
#   PM_BOOTSTRAP_OLLAMA      "1" to install Ollama + pull a model (default: off; auto-on if a GPU
#                            is detected via nvidia-smi)
#   PM_OLLAMA_MODEL          model to pull when Ollama is enabled (default "qwen2.5-coder:7b")
#   PM_REPO_URL              repo to clone (default the public GitHub repo)
#   PM_REPO_DIR              where to clone it (default "$HOME/.pm-runner/runner-main")
#   PM_BOOTSTRAP_CLONE       "0" to skip the clone step (default "1")
set -euo pipefail

SUDO="${PM_BOOTSTRAP_SUDO-sudo}"
APT_GET="${PM_BOOTSTRAP_APT_GET:-apt-get}"
GITLEAKS_DIR="${PM_BOOTSTRAP_GITLEAKS_DIR:-/usr/local/bin}"
NODE_MAJOR="${PM_BOOTSTRAP_NODE_MAJOR:-24}"
GITLEAKS_VERSION="${PM_BOOTSTRAP_GITLEAKS_VERSION:-8.30.1}"
OLLAMA_MODEL="${PM_OLLAMA_MODEL:-qwen2.5-coder:7b}"
REPO_URL="${PM_REPO_URL:-https://github.com/olivercai/project-manager.git}"
REPO_DIR="${PM_REPO_DIR:-$HOME/.pm-runner/runner-main}"

log() { printf '[bootstrap] %s\n' "$*" >&2; }
have() { command -v "$1" >/dev/null 2>&1; }

arch() {
  case "$(uname -m)" in
    x86_64 | amd64) echo "x64" ;;
    aarch64 | arm64) echo "arm64" ;;
    *) echo "x64" ;;
  esac
}

ensure_base_packages() {
  if have git && have curl && have tar; then
    log "base packages present (git, curl, tar)"
    return
  fi
  log "installing base packages (git, curl, ca-certificates, build-essential)"
  $SUDO "$APT_GET" update -y
  $SUDO "$APT_GET" install -y --no-install-recommends \
    git curl ca-certificates tar xz-utils build-essential
}

ensure_node() {
  if have node && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge "$NODE_MAJOR" ]; then
    log "node $(node -v) present (>= $NODE_MAJOR)"
    return
  fi
  log "installing Node.js $NODE_MAJOR via NodeSource"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | $SUDO -E bash -
  $SUDO "$APT_GET" install -y nodejs
}

ensure_pnpm() {
  if have pnpm; then
    log "pnpm $(pnpm -v 2>/dev/null) present"
    return
  fi
  log "enabling pnpm via corepack"
  $SUDO corepack enable
  corepack prepare pnpm@latest --activate
}

ensure_playwright_deps() {
  # Playwright's Chromium needs a set of system libraries. `install-deps` is itself idempotent
  # (apt no-ops already-installed packages), but gate on a marker so re-runs are instant.
  local marker="$HOME/.pm-runner/.playwright-deps-installed"
  if [ -f "$marker" ]; then
    log "playwright system deps already installed"
    return
  fi
  log "installing Playwright system dependencies"
  $SUDO env PATH="$PATH" pnpm exec playwright install-deps chromium || \
    npx --yes playwright install-deps chromium
  mkdir -p "$(dirname "$marker")"
  : >"$marker"
}

ensure_gitleaks() {
  if have gitleaks; then
    log "gitleaks $(gitleaks version 2>/dev/null || true) present"
    return
  fi
  log "installing gitleaks $GITLEAKS_VERSION"
  local a
  a="$(arch)"
  curl -fsSL \
    "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${a}.tar.gz" \
    | $SUDO tar -xz -C "$GITLEAKS_DIR" gitleaks
}

ensure_claude_cli() {
  if have claude; then
    log "claude CLI present"
    return
  fi
  log "installing the Claude CLI (@anthropic-ai/claude-code)"
  $SUDO npm install -g @anthropic-ai/claude-code
}

ensure_ollama() {
  local want="${PM_BOOTSTRAP_OLLAMA:-}"
  if [ -z "$want" ] && have nvidia-smi; then
    log "GPU detected; enabling Ollama"
    want="1"
  fi
  if [ "$want" != "1" ]; then
    log "Ollama not requested (no GPU / PM_BOOTSTRAP_OLLAMA!=1); skipping"
    return
  fi
  if ! have ollama; then
    log "installing Ollama"
    curl -fsSL https://ollama.com/install.sh | $SUDO sh
  else
    log "ollama present"
  fi
  # Pull the model if it isn't already local (idempotent).
  if ollama list 2>/dev/null | grep -q "${OLLAMA_MODEL%%:*}"; then
    log "ollama model $OLLAMA_MODEL already pulled"
  else
    log "pulling ollama model $OLLAMA_MODEL"
    ollama pull "$OLLAMA_MODEL"
  fi
}

ensure_repo() {
  if [ "${PM_BOOTSTRAP_CLONE:-1}" != "1" ]; then
    log "repo clone skipped (PM_BOOTSTRAP_CLONE != 1)"
    return
  fi
  if [ -d "$REPO_DIR/.git" ]; then
    log "repo already cloned at $REPO_DIR; fetching latest main"
    git -C "$REPO_DIR" fetch --quiet origin main
    git -C "$REPO_DIR" checkout --quiet --detach origin/main
  else
    log "cloning $REPO_URL into $REPO_DIR"
    mkdir -p "$(dirname "$REPO_DIR")"
    git clone --quiet "$REPO_URL" "$REPO_DIR"
    git -C "$REPO_DIR" checkout --quiet --detach origin/main
  fi
}

main() {
  log "starting on $(uname -s)/$(uname -m)"
  ensure_base_packages
  ensure_node
  ensure_pnpm
  ensure_playwright_deps
  ensure_gitleaks
  ensure_claude_cli
  ensure_ollama
  ensure_repo
  log "bootstrap complete"
}

main "$@"
