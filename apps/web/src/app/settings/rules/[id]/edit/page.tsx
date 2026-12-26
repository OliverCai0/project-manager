import { listAgentProfiles, listProfileRules } from "@pm/api";
import { getDb } from "@pm/db";
import { DEFAULT_AGENT_PROFILES } from "@pm/shared";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { updateRuleAction } from "@/app/actions/profile-rules";
import { getOwnerLogin } from "@/auth";
import { RuleForm } from "@/components/rule-form";

export const dynamic = "force-dynamic";

export default async function EditRulePage({ params }: { params: Promise<{ id: string }> }) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { id } = await params;
  const db = getDb();

  const [profiles, rules] = await Promise.all([listAgentProfiles(db), listProfileRules(db)]);
  const rule = rules.find((r) => r.id === id);
  if (!rule) notFound();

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
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">Edit rule</h1>
      <RuleForm
        action={updateRuleAction.bind(null, rule.id)}
        profileNames={profileNames}
        defaults={{
          profile: rule.profile,
          position: rule.position,
          label: rule.label,
          riskLevel: rule.riskLevel,
          appKey: rule.appKey,
        }}
        submitLabel="Save changes"
        cancelHref="/settings"
      />
    </main>
  );
}
