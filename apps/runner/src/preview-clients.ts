/**
 * Real clients behind the PM-45 preview sweep: Vercel REST API (using the Vercel CLI's stored
 * auth, so no new secret is provisioned) and GitHub via the `gh` CLI (same auth the pipeline
 * already uses to open PRs). Both are thin and untested; all decision logic lives in
 * preview-sweep.ts against the fake-able interfaces.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ClosedPr, GitHubClient, OpenPr, PreviewDeployment, VercelClient } from "./preview-sweep";
import { exec, run } from "./workspace/exec";

/**
 * Resolve a Vercel API token: VERCEL_TOKEN env var, else the Vercel CLI's auth.json (the Mac
 * runner is already `vercel login`-ed). The token is returned, never logged.
 */
export function resolveVercelToken(env: NodeJS.ProcessEnv = process.env): string {
  if (env.VERCEL_TOKEN) return env.VERCEL_TOKEN;
  const candidates = [
    join(homedir(), "Library", "Application Support", "com.vercel.cli", "auth.json"),
    join(homedir(), ".local", "share", "com.vercel.cli", "auth.json"),
    join(homedir(), ".config", "com.vercel.cli", "auth.json"),
    join(homedir(), ".vercel", "auth.json"),
  ];
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { token?: string };
      if (parsed.token) return parsed.token;
    } catch {
      // try the next location
    }
  }
  return "";
}

/**
 * Refresh the Vercel CLI's stored token (PM-50): it's short-lived and only refreshed when the
 * CLI itself runs, so a sweep running on its own interval eventually hits a 403 invalidToken on
 * a token that went stale between runs. Any authenticated CLI command re-touches auth.json, so
 * running a cheap one and re-reading the file picks up a fresh token without a full `vercel login`.
 */
export async function refreshVercelCliToken(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  await run("vercel", ["whoami"], process.cwd()).catch(() => {});
  return resolveVercelToken(env);
}

interface VercelListedDeployment {
  uid: string;
  url?: string;
  state?: string;
  readyState?: string;
  target?: string | null;
  created?: number;
  createdAt?: number;
  inspectorUrl?: string;
  meta?: { githubCommitRef?: string; githubCommitSha?: string };
}

export function vercelRestClient(opts: {
  project: string;
  team?: string;
  token?: string;
  baseUrl?: string;
  /** Injectable for tests; defaults to refreshVercelCliToken (runs `vercel whoami`, re-reads auth.json). */
  refreshToken?: () => Promise<string>;
}): VercelClient {
  let token = opts.token ?? resolveVercelToken();
  const refreshToken = opts.refreshToken ?? refreshVercelCliToken;
  const baseUrl = (opts.baseUrl ?? "https://api.vercel.com").replace(/\/$/, "");
  const teamQs = opts.team ? `&teamId=${encodeURIComponent(opts.team)}` : "";

  const request = (method: "GET" | "DELETE", path: string): Promise<Response> => {
    if (!token) throw new Error("no Vercel token (VERCEL_TOKEN or the Vercel CLI's auth.json)");
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
  };

  const call = async (method: "GET" | "DELETE", path: string): Promise<unknown> => {
    let res = await request(method, path);
    let body = res.ok ? "" : await res.text().catch(() => "");
    // PM-50: the stored CLI token is short-lived and may have expired since this client was
    // built. Refresh it once and retry before giving up — otherwise the sweep fails every run
    // until someone happens to run the Vercel CLI by hand.
    if (!res.ok && res.status === 403 && /invalid.?token/i.test(body)) {
      token = await refreshToken();
      res = await request(method, path);
      body = res.ok ? "" : await res.text().catch(() => "");
    }
    if (!res.ok) {
      throw new Error(`vercel ${method} ${path.split("?")[0]} → ${res.status}: ${body.slice(0, 300)}`);
    }
    return res.json();
  };

  return {
    async listDeployments(): Promise<PreviewDeployment[]> {
      // Ask Vercel for previews explicitly: the list endpoint reports `target: null` for preview
      // deployments, so filtering on the returned field alone would match nothing. Production is
      // excluded server-side by `target=preview`.
      const body = (await call(
        "GET",
        `/v6/deployments?app=${encodeURIComponent(opts.project)}&target=preview&limit=100${teamQs}`,
      )) as { deployments?: VercelListedDeployment[] };
      const deployments = (body.deployments ?? [])
        // defense in depth: never let anything marked production through
        .filter((d) => d.target !== "production")
        .map(
          (d): PreviewDeployment => ({
            id: d.uid,
            url: d.url ?? "",
            state: d.state ?? d.readyState ?? "UNKNOWN",
            target: "preview",
            branch: d.meta?.githubCommitRef ?? null,
            sha: d.meta?.githubCommitSha ?? null,
            createdAt: d.createdAt ?? d.created ?? 0,
            inspectorUrl: d.inspectorUrl,
          }),
        );
      // The list endpoint omits the error message; fetch it for errored previews so the failing
      // commit status can say why (best-effort — the sweep works without it).
      for (const d of deployments) {
        if (d.state !== "ERROR" || d.target !== "preview") continue;
        try {
          const detail = (await call("GET", `/v13/deployments/${d.id}?${teamQs.slice(1)}`)) as {
            errorMessage?: string;
          };
          if (detail.errorMessage) d.errorMessage = detail.errorMessage;
        } catch {
          // keep the generic description
        }
      }
      return deployments;
    },
    async deleteDeployment(d): Promise<void> {
      await call("DELETE", `/v13/deployments/${d.id}?${teamQs.slice(1)}`);
    },
  };
}

/** GitHub via the `gh` CLI, run inside a checkout of the repo (same auth the pipeline uses). */
export function ghCliGitHubClient(dir: string): GitHubClient {
  return {
    async listOpenPrs(): Promise<OpenPr[]> {
      const out = await run(
        "gh",
        [
          "pr",
          "list",
          "--state",
          "open",
          "--limit",
          "200",
          "--json",
          "number,headRefName,headRefOid,isCrossRepository,author",
        ],
        dir,
      );
      const rows = JSON.parse(out || "[]") as {
        number: number;
        headRefName: string;
        headRefOid: string;
        isCrossRepository?: boolean;
        author?: { login?: string } | null;
      }[];
      return rows.map((r) => ({
        number: r.number,
        branch: r.headRefName,
        headSha: r.headRefOid,
        sameRepo: r.isCrossRepository === false,
        author: r.author?.login,
      }));
    },
    async listClosedPrs(): Promise<ClosedPr[]> {
      const out = await run(
        "gh",
        ["pr", "list", "--state", "all", "--limit", "300", "--json", "headRefName,state,isCrossRepository"],
        dir,
      );
      const rows = JSON.parse(out || "[]") as {
        headRefName: string;
        state?: string;
        isCrossRepository?: boolean;
      }[];
      return rows
        .filter((r) => r.state && r.state !== "OPEN")
        .map((r) => ({
          branch: r.headRefName,
          state: r.state === "MERGED" ? ("MERGED" as const) : ("CLOSED" as const),
          sameRepo: r.isCrossRepository === false,
        }));
    },
    async branchExists(branch): Promise<boolean> {
      const r = await exec("gh", ["api", `repos/{owner}/{repo}/branches/${branch}`], { cwd: dir });
      if (r.code === 0) return true;
      if (/404|not found/i.test(`${r.stdout}${r.stderr}`)) return false;
      // Anything else (rate limit, network blip) is unknown, not "gone" — the caller treats a
      // thrown branchExists() the same as "still exists" and falls back to the min-age guard.
      throw new Error(`gh api branches/${branch} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
    },
    async getStatus(sha, context): Promise<string | null> {
      // Combined status: the newest status per context.
      const out = await run("gh", ["api", `repos/{owner}/{repo}/commits/${sha}/status`], dir);
      const body = JSON.parse(out) as { statuses?: { context: string; state: string }[] };
      return body.statuses?.find((s) => s.context === context)?.state ?? null;
    },
    async setCommitStatus(opts): Promise<void> {
      const args = [
        "api",
        `repos/{owner}/{repo}/statuses/${opts.sha}`,
        "-f",
        `state=${opts.state}`,
        "-f",
        `context=${opts.context}`,
        "-f",
        `description=${opts.description.slice(0, 140)}`,
      ];
      if (opts.targetUrl) args.push("-f", `target_url=${opts.targetUrl}`);
      await run("gh", args, dir);
    },
  };
}

/**
 * Open PRs created by the runner pipeline: `agent/…` branches in this repo, opened by the
 * runner's own gh login. Fork PRs and other authors never count, so strangers can't stall the
 * runner by opening PRs with agent-looking branch names (PM-65). Fails closed on unknown fields.
 */
export function countOpenAgentPrs(
  github: GitHubClient,
  viewerLogin: () => Promise<string>,
): () => Promise<number> {
  return async () => {
    const me = await viewerLogin();
    return (await github.listOpenPrs()).filter(
      (pr) => pr.branch.startsWith("agent/") && pr.sameRepo === true && pr.author === me,
    ).length;
  };
}

/** The `gh` login (cached after the first successful lookup). */
export function ghViewerLogin(dir: string): () => Promise<string> {
  let cached: string | null = null;
  return async () => {
    if (cached) return cached;
    const login = (await run("gh", ["api", "user", "--jq", ".login"], dir)).trim();
    if (!login) throw new Error("could not determine the gh login");
    cached = login;
    return login;
  };
}
