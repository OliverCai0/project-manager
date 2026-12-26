import { ApiError, getAgentProfileByName } from "@pm/api";
import { getDb } from "@pm/db";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { updateProfileAction } from "@/app/actions/profiles";
import { getOwnerLogin } from "@/auth";
import { ProfileForm } from "@/components/profile-form";

export const dynamic = "force-dynamic";

export default async function EditProfilePage({ params }: { params: Promise<{ name: string }> }) {
  if (!(await getOwnerLogin())) redirect("/signin");
  const { name } = await params;
  const db = getDb();

  let profile: Awaited<ReturnType<typeof getAgentProfileByName>>;
  try {
    profile = await getAgentProfileByName(db, decodeURIComponent(name));
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  }

  return (
    <main className="mx-auto max-w-2xl px-6 py-10">
      <div className="mb-6">
        <Link href="/settings" className="text-sm text-neutral-400 hover:text-neutral-100">
          ← Settings
        </Link>
      </div>
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">Edit {profile.name}</h1>
      <ProfileForm
        action={updateProfileAction.bind(null, profile.name)}
        defaults={{
          model: profile.model,
          maxAgentMinutes: profile.maxAgentMinutes,
          reviewerModel: profile.reviewerModel,
          extraDisallowedTools: profile.extraDisallowedTools,
          active: profile.active,
        }}
        submitLabel="Save changes"
        cancelHref="/settings"
        mode="update"
      />
    </main>
  );
}
