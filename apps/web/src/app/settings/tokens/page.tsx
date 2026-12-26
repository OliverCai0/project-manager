import { listTokens } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { redirect } from "next/navigation";
import { createTokenAction, revokeTokenAction } from "@/app/actions/tokens";
import { getOwnerLogin } from "@/auth";
import { TokenForm } from "@/components/token-form";
import { formatTime } from "@/lib/ui";

export const dynamic = "force-dynamic";

/** API token management (PM-7). */
export default async function TokensPage() {
  if (!(await getOwnerLogin())) redirect("/signin");
  const tokens = await listTokens(getDb());

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
      <div className="mb-2">
        <Link href="/settings" className="text-sm text-neutral-400 hover:text-neutral-100">
          ← Settings
        </Link>
      </div>
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">API tokens</h1>

      <section className="mb-10 rounded-lg border border-neutral-800 p-4">
        <h2 className="mb-3 text-sm font-semibold text-neutral-200">New token</h2>
        <TokenForm action={createTokenAction} />
      </section>

      <section>
        <h2 className="mb-3 text-sm font-semibold text-neutral-200">Tokens</h2>
        <div className="overflow-x-auto rounded-lg border border-neutral-800">
          <table className="w-full text-sm" data-testid="tokens-table">
            <thead>
              <tr className="text-left text-xs text-neutral-500">
                <th className="px-3 py-2 font-medium">Name</th>
                <th className="px-3 py-2 font-medium">Principal</th>
                <th className="px-3 py-2 font-medium">Scopes</th>
                <th className="px-3 py-2 font-medium">Prefix</th>
                <th className="px-3 py-2 font-medium">Created</th>
                <th className="px-3 py-2 font-medium">Last used</th>
                <th className="px-3 py-2 font-medium" />
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr
                  key={t.id}
                  data-testid={`token-${t.name}`}
                  className={`border-t border-neutral-800 ${t.revokedAt ? "text-neutral-600" : "text-neutral-300"}`}
                >
                  <td className="px-3 py-2">{t.name}</td>
                  <td className="px-3 py-2 font-mono text-xs">{t.principal}</td>
                  <td className="px-3 py-2 text-xs">{t.scopes.join(", ")}</td>
                  <td className="px-3 py-2 font-mono text-xs">{t.prefix}…</td>
                  <td className="px-3 py-2 font-mono text-xs">{formatTime(t.createdAt)}</td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {t.lastUsedAt ? formatTime(t.lastUsedAt) : "never"}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {t.revokedAt ? (
                      <span className="text-xs">revoked {formatTime(t.revokedAt)}</span>
                    ) : (
                      <form action={revokeTokenAction.bind(null, t.id)}>
                        <button
                          type="submit"
                          aria-label={`Revoke ${t.name}`}
                          className="min-h-11 rounded-md border border-red-900 px-2.5 py-1 text-xs text-red-300 hover:bg-red-950 sm:min-h-0"
                        >
                          Revoke
                        </button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
