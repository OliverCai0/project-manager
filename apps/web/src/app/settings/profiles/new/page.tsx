import Link from "next/link";
import { redirect } from "next/navigation";
import { createProfileAction } from "@/app/actions/profiles";
import { getOwnerLogin } from "@/auth";
import { ProfileForm } from "@/components/profile-form";

export default async function NewProfilePage() {
  if (!(await getOwnerLogin())) redirect("/signin");

  return (
    <main className="mx-auto max-w-2xl px-6 py-10">
      <div className="mb-6">
        <Link href="/settings" className="text-sm text-neutral-400 hover:text-neutral-100">
          ← Settings
        </Link>
      </div>
      <h1 className="mb-6 text-xl font-semibold text-neutral-100">Create a profile</h1>
      <ProfileForm
        action={createProfileAction}
        submitLabel="Create profile"
        cancelHref="/settings"
        mode="create"
      />
    </main>
  );
}
