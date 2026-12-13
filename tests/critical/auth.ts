/**
 * Test-only session minting for E2E tests.
 *
 * There is NO test-only login path in the application. Instead, tests mint a regular Auth.js
 * session cookie signed with the AUTH_SECRET of the server under test. The local/CI test server
 * is started with the public dummy secret below; production uses a real secret that never leaves
 * Vercel, so these cookies are rejected there (see "forged session" test). The allowlist is
 * re-checked on every request, so a valid cookie for a non-allowed login is rejected too.
 */
import { encode } from "@auth/core/jwt";

/** Public, intentionally non-secret. Only ever used by the local/CI test server. */
export const E2E_AUTH_SECRET = "e2e-dummy-secret-public-not-used-in-any-real-environment"; // gitleaks:allow
export const E2E_OWNER = "e2e-owner";

export interface SessionCookie {
  name: string;
  value: string;
  url: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Lax";
}

export async function mintSessionCookie(
  baseURL: string,
  opts: { login: string; secret?: string },
): Promise<SessionCookie> {
  const secure = baseURL.startsWith("https://");
  const name = secure ? "__Secure-authjs.session-token" : "authjs.session-token";
  const value = await encode({
    token: { sub: opts.login, name: opts.login, login: opts.login },
    secret: opts.secret ?? E2E_AUTH_SECRET,
    salt: name,
  });
  return { name, value, url: baseURL, httpOnly: true, secure, sameSite: "Lax" };
}
