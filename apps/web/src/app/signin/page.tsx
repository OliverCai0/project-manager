import { redirect } from "next/navigation";
import { auth, signIn } from "@/auth";

export default async function SignInPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const session = await auth();
  if (session?.user?.login) redirect("/");
  const { error } = await searchParams;

  return (
    <main className="flex min-h-screen items-center justify-center">
      <div className="w-full max-w-sm rounded-xl border border-neutral-800 bg-neutral-900 p-8">
        <h1 className="mb-1 text-lg font-semibold text-neutral-100">Project Manager</h1>
        <p className="mb-6 text-sm text-neutral-400">Sign in to continue.</p>
        {error ? (
          <p className="mb-4 rounded-md bg-red-950 px-3 py-2 text-sm text-red-300" role="alert">
            Sign-in failed or this account is not allowed.
          </p>
        ) : null}
        <form
          action={async () => {
            "use server";
            await signIn("github", { redirectTo: "/" });
          }}
        >
          <button
            type="submit"
            className="w-full rounded-md bg-neutral-100 px-4 py-2 text-sm font-medium text-neutral-900 hover:bg-white"
          >
            Sign in with GitHub
          </button>
        </form>
      </div>
    </main>
  );
}
