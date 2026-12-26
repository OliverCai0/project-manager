/** PM-7: token management — plaintext once, hash only, immediate revocation, owner-only writes. */
import { apiTokens, type Db, generateToken, hashToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";
import type { Principal } from "./principal";

let db: Db;
let close: () => Promise<void>;
let api: Api;
const tok: Record<string, string> = {};
// biome-ignore lint/suspicious/noExplicitAny: JSON bodies in tests
type Res = { status: number; body: any; headers: Headers };

/** "session" simulates the signed-in owner (web session principal); others use bearer tokens. */
async function call(
  method: string,
  path: string,
  body?: unknown,
  who = "session",
  bearer?: string,
): Promise<Res> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (who !== "session" || bearer) headers.authorization = `Bearer ${bearer ?? tok[who]}`;
  const res = await api.request(`/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json(), headers: res.headers };
}

beforeEach(async () => {
  ({ db, close } = await createTestDb());
  const owner: Principal = { id: "user:owner", kind: "user", scopes: ["admin"] };
  api = createApi({
    getDb: () => db,
    getSessionPrincipal: async (req) => (req.headers.get("authorization") ? null : owner),
  });
  for (const [name, principal, scopes] of [
    ["adminAgent", "agent:boss", ["admin"]],
    ["writer", "agent:worker", ["read", "write"]],
  ] as const) {
    const t = generateToken();
    await db
      .insert(apiTokens)
      .values({ name, principal, tokenHash: t.hash, prefix: t.prefix, scopes: [...scopes] });
    tok[name] = t.token;
  }
});
afterEach(async () => close());

const create = (body: unknown = { name: "planner", principal: "agent:planner", scopes: ["read"] }) =>
  call("POST", "/tokens", body);

describe("token management", () => {
  it("creates a token: plaintext returned once, only the hash stored, no-store response", async () => {
    const r = await create();
    expect(r.status).toBe(201);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body.plaintext).toMatch(/^pm_/);
    expect(r.body.token).toMatchObject({ name: "planner", principal: "agent:planner", scopes: ["read"] });
    expect(r.body.token.tokenHash).toBeUndefined();

    const [row] = await db.select().from(apiTokens).where(eq(apiTokens.id, r.body.token.id));
    expect(row?.tokenHash).toBe(hashToken(r.body.plaintext));
    expect(JSON.stringify(row)).not.toContain(r.body.plaintext);

    const list = await call("GET", "/tokens");
    expect(JSON.stringify(list.body)).not.toContain(r.body.plaintext);
    expect(JSON.stringify(list.body)).not.toContain("tokenHash");

    // The new token works with exactly its scopes.
    expect((await call("GET", "/apps", undefined, "x", r.body.plaintext)).status).toBe(200);
    expect((await call("POST", "/apps", { key: "NO", name: "no" }, "x", r.body.plaintext)).status).toBe(403);
  });

  it("revocation takes effect immediately (401)", async () => {
    const r = await create();
    expect((await call("GET", "/apps", undefined, "x", r.body.plaintext)).status).toBe(200);
    const revoked = await call("DELETE", `/tokens/${r.body.token.id}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.token.revokedAt).toBeTruthy();
    expect((await call("GET", "/apps", undefined, "x", r.body.plaintext)).status).toBe(401);
    // Revoking again is harmless; unknown ids 404.
    expect((await call("DELETE", `/tokens/${r.body.token.id}`)).status).toBe(200);
    expect((await call("DELETE", "/tokens/00000000-0000-0000-0000-000000000000")).status).toBe(404);
    expect((await call("DELETE", "/tokens/nope")).status).toBe(400);
  });

  it("non-admin tokens get 403 on every token endpoint", async () => {
    expect((await call("GET", "/tokens", undefined, "writer")).status).toBe(403);
    expect(
      (await call("POST", "/tokens", { name: "x", principal: "agent:x", scopes: ["read"] }, "writer")).status,
    ).toBe(403);
    expect(
      (await call("DELETE", "/tokens/00000000-0000-0000-0000-000000000000", undefined, "writer")).status,
    ).toBe(403);
  });

  it("an admin-scoped AGENT token can list but not create or revoke (no self-escalation)", async () => {
    expect((await call("GET", "/tokens", undefined, "adminAgent")).status).toBe(200);
    expect(
      (await call("POST", "/tokens", { name: "x", principal: "agent:x", scopes: ["admin"] }, "adminAgent"))
        .status,
    ).toBe(403);
    const r = await create();
    expect((await call("DELETE", `/tokens/${r.body.token.id}`, undefined, "adminAgent")).status).toBe(403);
  });

  it("validates input: no user: principals, known scopes only", async () => {
    expect((await create({ name: "x", principal: "user:mallory", scopes: ["read"] })).status).toBe(422);
    expect((await create({ name: "x", principal: "agent:x", scopes: ["root"] })).status).toBe(422);
    expect((await create({ name: "x", principal: "agent:x", scopes: [] })).status).toBe(422);
    expect((await create({ name: "", principal: "agent:x", scopes: ["read"] })).status).toBe(422);
  });

  it("records activity without the secret", async () => {
    const r = await create();
    const rows = await db.query.activity.findMany();
    const created = rows.find((a) => a.type === "token.created");
    expect(created?.actor).toBe("user:owner");
    expect(JSON.stringify(created)).not.toContain(r.body.plaintext);
  });
});
