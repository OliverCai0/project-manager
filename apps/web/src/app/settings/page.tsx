import { listAgentProfiles, listProfileRules } from "@pm/api";
import { getDb } from "@pm/db";
import { DEFAULT_AGENT_PROFILES, DEFAULT_PROFILE_RULES } from "@pm/shared";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  if (!(await getOwnerLogin())) redirect("/signin");

  const db = getDb();
  const [profiles, rules] = await Promise.all([listAgentProfiles(db), listProfileRules(db)]);
  const configuredNames = new Set(profiles.map((p) => p.name));
  const builtins = DEFAULT_AGENT_PROFILES.filter((p) => !configuredNames.has(p.name));

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <div className="mb-2">
        <Link href="/" className="text-sm text-neutral-400 hover:text-neutral-100">
          ← Issues
        </Link>
      </div>
      <header className="mb-6 flex flex-wrap items-baseline gap-3">
        <h1 className="text-xl font-semibold text-neutral-100">Settings</h1>
        <Link
          href="/settings/tokens"
          className="ml-auto rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
        >
          API tokens
        </Link>
      </header>

      <section className="mb-10">
        <header className="mb-3 flex items-baseline gap-3">
          <h2 className="text-sm font-semibold text-neutral-200">Agent profiles</h2>
          <Link
            href="/settings/profiles/new"
            className="ml-auto rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
          >
            New profile
          </Link>
        </header>
        <p className="mb-3 text-xs text-neutral-500">
          A profile picks the model, time limit and tool policy for a run. A configured profile shadows a
          built-in one of the same name.
        </p>
        <div className="overflow-x-auto rounded-lg border border-neutral-800">
          <table className="w-full text-sm" data-testid="profiles-table">
            <thead>
              <tr className="text-left text-xs text-neutral-500">
                <th className="px-4 py-2 font-medium">Name</th>
                <th className="px-4 py-2 font-medium">Model</th>
                <th className="px-4 py-2 font-medium">Max minutes</th>
                <th className="px-4 py-2 font-medium">Reviewer model</th>
                <th className="px-4 py-2 font-medium">Active</th>
                <th className="px-4 py-2 font-medium" />
              </tr>
            </thead>
            <tbody>
              {profiles.map((p) => (
                <tr key={p.id} data-testid={`profile-${p.name}`} className="border-t border-neutral-800">
                  <td className="px-4 py-2.5 font-mono text-xs text-neutral-200">{p.name}</td>
                  <td className="px-4 py-2.5 text-neutral-300">{p.model}</td>
                  <td className="px-4 py-2.5 text-neutral-400">{p.maxAgentMinutes}</td>
                  <td className="px-4 py-2.5 text-neutral-400">{p.reviewerModel ?? "—"}</td>
                  <td className="px-4 py-2.5">
                    <span
                      className={`rounded px-2 py-0.5 text-xs ${
                        p.active ? "bg-emerald-950 text-emerald-300" : "bg-neutral-800 text-neutral-400"
                      }`}
                    >
                      {p.active ? "active" : "inactive"}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <Link
                      href={`/settings/profiles/${p.name}/edit`}
                      className="text-xs text-neutral-400 hover:text-neutral-100"
                    >
                      Edit
                    </Link>
                  </td>
                </tr>
              ))}
              {builtins.map((p) => (
                <tr key={p.name} className="border-t border-neutral-800 text-neutral-500">
                  <td className="px-4 py-2.5 font-mono text-xs">{p.name}</td>
                  <td className="px-4 py-2.5">{p.model}</td>
                  <td className="px-4 py-2.5">{p.maxAgentMinutes}</td>
                  <td className="px-4 py-2.5">{p.reviewerModel ?? "—"}</td>
                  <td className="px-4 py-2.5">
                    <span className="rounded bg-neutral-900 px-2 py-0.5 text-xs">built-in</span>
                  </td>
                  <td className="px-4 py-2.5" />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="mb-10">
        <header className="mb-3 flex items-baseline gap-3">
          <h2 className="text-sm font-semibold text-neutral-200">Routing rules</h2>
          <Link
            href="/settings/rules/new"
            className="ml-auto rounded-md border border-neutral-800 px-2.5 py-1 text-xs text-neutral-300 hover:bg-neutral-900"
          >
            New rule
          </Link>
        </header>
        <p className="mb-3 text-xs text-neutral-500">
          Evaluated in order; the first rule whose conditions all match wins. An issue labeled{" "}
          <code className="rounded bg-neutral-900 px-1 py-0.5">model:&lt;name&gt;</code> overrides routing
          entirely. Configured rules run before the built-in defaults below.
        </p>
        <div className="overflow-x-auto rounded-lg border border-neutral-800">
          <table className="w-full text-sm" data-testid="rules-table">
            <thead>
              <tr className="text-left text-xs text-neutral-500">
                <th className="px-4 py-2 font-medium">#</th>
                <th className="px-4 py-2 font-medium">Label</th>
                <th className="px-4 py-2 font-medium">Risk</th>
                <th className="px-4 py-2 font-medium">App</th>
                <th className="px-4 py-2 font-medium">Profile</th>
                <th className="px-4 py-2 font-medium" />
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.id} data-testid={`rule-${r.id}`} className="border-t border-neutral-800">
                  <td className="px-4 py-2.5 text-neutral-400">{r.position}</td>
                  <td className="px-4 py-2.5 text-neutral-300">{r.label ?? "any"}</td>
                  <td className="px-4 py-2.5 text-neutral-300">{r.riskLevel ?? "any"}</td>
                  <td className="px-4 py-2.5 text-neutral-300">{r.appKey ?? "any"}</td>
                  <td className="px-4 py-2.5 font-mono text-xs text-neutral-200">{r.profile}</td>
                  <td className="px-4 py-2.5 text-right">
                    <Link
                      href={`/settings/rules/${r.id}/edit`}
                      className="text-xs text-neutral-400 hover:text-neutral-100"
                    >
                      Edit
                    </Link>
                  </td>
                </tr>
              ))}
              {DEFAULT_PROFILE_RULES.map((r) => (
                <tr
                  key={`${r.label}-${r.riskLevel}-${r.appKey}-${r.profile}`}
                  className="border-t border-neutral-800 text-neutral-500"
                >
                  <td className="px-4 py-2.5">built-in</td>
                  <td className="px-4 py-2.5">{r.label ?? "any"}</td>
                  <td className="px-4 py-2.5">{r.riskLevel ?? "any"}</td>
                  <td className="px-4 py-2.5">{r.appKey ?? "any"}</td>
                  <td className="px-4 py-2.5 font-mono text-xs">{r.profile}</td>
                  <td className="px-4 py-2.5" />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="mb-3 text-sm font-semibold text-neutral-200">Runner limits</h2>
        <div className="rounded-lg border border-neutral-800 p-4 text-sm text-neutral-300">
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <dt className="text-xs uppercase tracking-wide text-neutral-500">Max concurrent runs</dt>
              <dd className="mt-0.5">1 (default)</dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wide text-neutral-500">Memory threshold</dt>
              <dd className="mt-0.5">4 GB available (default)</dd>
            </div>
          </dl>
          <p className="mt-4 text-xs text-neutral-500">
            These are per-runner process settings, not stored centrally — the control plane is stateless and
            runners connect outbound. Change them by setting{" "}
            <code className="rounded bg-neutral-900 px-1 py-0.5">PM_MAX_CONCURRENT</code> and{" "}
            <code className="rounded bg-neutral-900 px-1 py-0.5">PM_MIN_AVAILABLE_GB</code> in the runner's
            environment (see <code className="rounded bg-neutral-900 px-1 py-0.5">apps/runner/README.md</code>
            ) and restarting the daemon.
          </p>
        </div>
      </section>
    </main>
  );
}
