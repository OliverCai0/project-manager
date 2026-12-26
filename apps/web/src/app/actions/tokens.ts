"use server";

/**
 * Server actions for API token management (PM-7). Server actions are public HTTP endpoints, so the
 * owner session is re-checked on every call; the service additionally requires a `user:` actor.
 * The plaintext is returned to the form exactly once and never logged or persisted.
 */
import { ApiError, CreateTokenInput, createToken, revokeToken } from "@pm/api";
import { getDb } from "@pm/db";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";

export interface TokenFormState {
  error?: string;
  created?: { name: string; principal: string; scopes: string[]; plaintext: string };
}

async function requireActor(): Promise<string> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  return `user:${login}`;
}

export async function createTokenAction(_prev: TokenFormState, fd: FormData): Promise<TokenFormState> {
  const actor = await requireActor();
  const parsed = CreateTokenInput.safeParse({
    name: fd.get("name"),
    principal: fd.get("principal"),
    scopes: fd.getAll("scopes"),
  });
  if (!parsed.success) {
    return {
      error: parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
    };
  }
  try {
    const { token, plaintext } = await createToken(getDb(), actor, parsed.data);
    revalidatePath("/settings/tokens");
    return { created: { name: token.name, principal: token.principal, scopes: token.scopes, plaintext } };
  } catch (err) {
    if (err instanceof ApiError) return { error: err.message };
    throw err;
  }
}

export async function revokeTokenAction(id: string, _fd: FormData): Promise<void> {
  const actor = await requireActor();
  await revokeToken(getDb(), actor, id);
  revalidatePath("/settings/tokens");
}
