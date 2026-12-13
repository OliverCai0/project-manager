import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";

/** Comma-separated GitHub logins allowed to sign in (single-owner system). */
export function allowedLogins(): string[] {
  return (process.env.ALLOWED_GITHUB_LOGINS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isAllowedLogin(login: string | null | undefined): login is string {
  return !!login && allowedLogins().includes(login.toLowerCase());
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [GitHub],
  session: { strategy: "jwt" },
  pages: { signIn: "/signin", error: "/signin" },
  callbacks: {
    signIn({ profile }) {
      return isAllowedLogin(typeof profile?.login === "string" ? profile.login : null);
    },
    jwt({ token, profile }) {
      if (profile && typeof profile.login === "string") token.login = profile.login;
      return token;
    },
    session({ session, token }) {
      if (typeof token.login === "string") session.user.login = token.login;
      return session;
    },
  },
});

declare module "next-auth" {
  interface Session {
    user: { login?: string; name?: string | null; email?: string | null; image?: string | null };
  }
}

/**
 * The signed-in owner's GitHub login, or null. Re-checks the allowlist on every call so that
 * removing a login from ALLOWED_GITHUB_LOGINS immediately revokes existing sessions.
 */
export async function getOwnerLogin(): Promise<string | null> {
  const session = await auth();
  const login = session?.user?.login;
  return isAllowedLogin(login) ? login : null;
}
