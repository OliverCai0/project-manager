/**
 * API token management (PM-7). Tokens are random secrets; only their SHA-256 hash is stored and
 * the plaintext is returned exactly once, at creation.
 *
 * Security: creating and revoking tokens requires the OWNER (a `user:` principal, i.e. the
 * signed-in web session) — not merely the `admin` scope — so an agent holding an admin token can't
 * mint itself new credentials or revoke the owner's. Listing needs `admin` (enforced by the
 * route). Tokens can't be issued for `user:` principals.
 */
import { apiTokens, type Db, generateToken } from "@pm/db";
import { TOKEN_SCOPES, type TokenScope } from "@pm/shared";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { ApiError } from "../errors";
import { recordActivity } from "./activity";

export const CreateTokenInput = z.object({
  name: z.string().trim().min(1).max(100),
  /** e.g. "agent:planner", "runner:macbook", "service:alerts" — never "user:". */
  principal: z
    .string()
    .trim()
    .regex(
      /^(agent|runner|service):[a-z0-9][a-z0-9._-]{0,62}$/i,
      "principal must look like agent:<name>, runner:<name> or service:<name>",
    ),
  scopes: z.array(z.enum(TOKEN_SCOPES)).min(1).max(TOKEN_SCOPES.length),
});
export type CreateTokenInput = z.infer<typeof CreateTokenInput>;

export interface TokenDto {
  id: string;
  name: string;
  principal: string;
  prefix: string;
  scopes: TokenScope[];
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

const columns = {
  id: apiTokens.id,
  name: apiTokens.name,
  principal: apiTokens.principal,
  prefix: apiTokens.prefix,
  scopes: apiTokens.scopes,
  createdAt: apiTokens.createdAt,
  lastUsedAt: apiTokens.lastUsedAt,
  revokedAt: apiTokens.revokedAt,
};

function requireOwner(actor: string) {
  if (!actor.startsWith("user:")) {
    throw new ApiError(403, "forbidden", "Only the owner (signed-in session) can create or revoke tokens");
  }
}

/** Never includes the hash. Active tokens first, newest first. */
export async function listTokens(db: Db): Promise<TokenDto[]> {
  const rows = await db.select(columns).from(apiTokens).orderBy(desc(apiTokens.createdAt));
  return (rows as TokenDto[]).sort((a, b) => Number(!!a.revokedAt) - Number(!!b.revokedAt));
}

export async function createToken(
  db: Db,
  actor: string,
  input: CreateTokenInput,
): Promise<{ token: TokenDto; plaintext: string }> {
  requireOwner(actor);
  const scopes = [...new Set(input.scopes)];
  const t = generateToken();
  const [row] = await db
    .insert(apiTokens)
    .values({ name: input.name, principal: input.principal, tokenHash: t.hash, prefix: t.prefix, scopes })
    .returning(columns);
  if (!row) throw new Error("insert failed");
  await recordActivity(db, {
    actor,
    type: "token.created",
    data: { id: row.id, name: row.name, principal: row.principal, scopes, prefix: row.prefix },
  });
  return { token: row as TokenDto, plaintext: t.token };
}

/** Revokes immediately (the auth middleware rejects revoked tokens). Idempotent-ish: 404 if unknown. */
export async function revokeToken(db: Db, actor: string, id: string): Promise<TokenDto> {
  requireOwner(actor);
  if (!z.string().uuid().safeParse(id).success) throw new ApiError(400, "bad_request", "Invalid token id");
  const [row] = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.id, id), isNull(apiTokens.revokedAt)))
    .returning(columns);
  if (row) {
    await recordActivity(db, {
      actor,
      type: "token.revoked",
      data: { id: row.id, name: row.name, principal: row.principal, prefix: row.prefix },
    });
    return row as TokenDto;
  }
  const [existing] = await db.select(columns).from(apiTokens).where(eq(apiTokens.id, id)).limit(1);
  if (!existing) throw new ApiError(404, "not_found", `Token ${id} not found`);
  return existing as TokenDto; // already revoked
}
