import { listAgentProfiles } from "@pm/api";
import { getDb } from "@pm/db";
import { DEFAULT_AGENT_PROFILES } from "@pm/shared";
import Link from "next/link";
import { redirect } from "next/navigation";
import { createRuleAction } from "@/app/actions/profile-rules";
import { getOwnerLogin } from "@/auth";
import { RuleForm } from "@/components/rule-form";

export const dynamic = "force-dynamic";

export default async function NewRulePage() {
  if (!(await getOwnerLogin())) redirect("/signin");

  const profiles = await listAgentProfiles(getDb());
  const profileNames = [
    ...new Set([...profiles.map((p) => p.name), ...DEFAULT_AGENT_PROFILES.map((p) => p.name)]),
  ].sort();

  return (
    <main className="mx-auto max-w-2xl px-6 py-10">
      <div className="mb-6">
        <Link href="/settings" className="text-sm text-neutral-400 hover:text-neutral-100">
          ← Settings
        </Link>
      </div>
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">Create a routing rule</h1>
      <RuleForm
        action={createRuleAction}
        profileNames={profileNames}
        submitLabel="Create rule"
        cancelHref="/settings"
      />
    </main>
  );
}
