import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";

/** Comma-separated GitHub logins allowed to sign in (single-owner system). */
function allowedLogins(): string[] {
  return (process.env.ALLOWED_GITHUB_LOGINS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [GitHub],
  session: { strategy: "jwt" },
  pages: { signIn: "/signin", error: "/signin" },
  callbacks: {
    signIn({ profile }) {
      const login = typeof profile?.login === "string" ? profile.login.toLowerCase() : "";
      return login !== "" && allowedLogins().includes(login);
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
