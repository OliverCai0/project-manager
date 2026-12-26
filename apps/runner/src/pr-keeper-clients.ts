/**
 * Real GitHub client behind the PM-62 PR keeper, via the `gh` CLI (same auth the pipeline and
 * the preview sweep already use). Thin and untested — all decision logic lives in pr-keeper.ts
 * against the fake-able KeeperGitHubClient interface, same split as preview-clients.ts/preview-sweep.ts.
 */
import type { KeeperGitHubClient, KeeperPr } from "./pr-keeper";
import { exec, run } from "./workspace/exec";

export interface GhPrListRow {
  number: number;
  url: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string | null;
  labels: { name: string }[];
  comments: { body: string; author?: { login?: string } | null }[];
  isCrossRepository?: boolean;
  headRepositoryOwner?: { login?: string } | null;
}

/**
 * Security filter (PM-62 review). The repo is public:
 *  - anyone can open a PR from a fork whose branch happens to be named `agent/...` — the keeper
 *    must never check out, install, run an agent on, or merge code it didn't push itself, so only
 *    same-repo PRs count;
 *  - anyone can comment "Reviewer verdict: APPROVED" — only verdict comments authored by the
 *    runner's own GitHub identity (the `gh` login it posts reviews with) are trusted.
 */
export function selectAgentPrRows(rows: GhPrListRow[], viewerLogin: string): GhPrListRow[] {
  return rows
    .filter((r) => r.headRefName.startsWith("agent/") && r.isCrossRepository === false)
    .map((r) => ({ ...r, comments: r.comments.filter((c) => c.author?.login === viewerLogin) }));
}

async function checksState(dir: string, number: number): Promise<KeeperPr["checksState"]> {
  // `gh pr checks` exits non-zero whenever any check is pending or failing, even though it still
  // prints valid JSON — so read stdout regardless of the exit code.
  const r = await exec("gh", ["pr", "checks", String(number), "--json", "bucket"], { cwd: dir });
  let buckets: { bucket: string }[] = [];
  try {
    buckets = JSON.parse(r.stdout || "[]");
  } catch {
    buckets = [];
  }
  if (!buckets.length) return "none";
  if (buckets.some((b) => b.bucket === "fail" || b.bucket === "cancel")) return "failure";
  if (buckets.some((b) => b.bucket === "pending")) return "pending";
  return "success";
}

export function ghCliKeeperClient(dir: string): KeeperGitHubClient {
  let viewer: string | null = null;
  const viewerLogin = async () => {
    viewer ??= (await run("gh", ["api", "user", "--jq", ".login"], dir)).trim();
    if (!viewer) throw new Error("could not determine the gh login");
    return viewer;
  };
  return {
    async listOpenAgentPrs(): Promise<KeeperPr[]> {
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
          "number,url,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus,reviewDecision,labels,comments,isCrossRepository",
        ],
        dir,
      );
      const rows = JSON.parse(out || "[]") as GhPrListRow[];
      const agentPrs = selectAgentPrRows(rows, await viewerLogin());
      const prs: KeeperPr[] = [];
      for (const r of agentPrs) {
        prs.push({
          number: r.number,
          url: r.url,
          branch: r.headRefName,
          headSha: r.headRefOid,
          baseBranch: r.baseRefName,
          mergeable: r.mergeable as KeeperPr["mergeable"],
          mergeStateStatus: r.mergeStateStatus,
          reviewDecision: r.reviewDecision,
          labels: r.labels.map((l) => l.name),
          comments: r.comments,
          checksState: await checksState(dir, r.number),
        });
      }
      return prs;
    },
    async updateBranch(pr): Promise<void> {
      await run("gh", ["pr", "update-branch", String(pr.number)], dir);
    },
    async mergeSquash(pr): Promise<void> {
      await run("gh", ["pr", "merge", String(pr.number), "--squash", "--match-head-commit", pr.headSha], dir);
    },
    async comment(pr, body): Promise<void> {
      await run("gh", ["pr", "comment", String(pr.number), "--body", body], dir);
    },
  };
}
