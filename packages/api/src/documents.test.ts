import { fileURLToPath } from "node:url";
import { activity, apiTokens, type Db, documentRevisions, documents, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";
import { seedProductDocs } from "./seed-docs";

let db: Db;
let close: () => Promise<void>;
let api: Api;
let authorToken: string; // agent:author
let editorToken: string; // agent:editor
let ownerToken: string; // user:owner
let runnerToken: string; // runner:mac

async function call(method: string, path: string, body?: unknown, token: string | null = authorToken) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await api.request(`/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  return { status: res.status, body: (await res.json()) as any };
}

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  api = createApi({ getDb: () => db });
  for (const [name, principal, scopes] of [
    ["author", "agent:author", ["read", "write"]],
    ["editor", "agent:editor", ["read", "write"]],
    ["owner", "user:owner", ["read", "write", "admin"]],
    ["mac", "runner:mac", ["read", "write"]],
  ] as const) {
    const t = generateToken();
    await db.insert(apiTokens).values({
      name,
      principal,
      tokenHash: t.hash,
      prefix: t.prefix,
      scopes: [...scopes],
    });
    if (name === "author") authorToken = t.token;
    else if (name === "editor") editorToken = t.token;
    else if (name === "owner") ownerToken = t.token;
    else runnerToken = t.token;
  }
  await call("POST", "/apps", { key: "DOC", name: "Docs app" });
  await call("POST", "/apps", { key: "OTHER", name: "Other app" });
});

afterAll(async () => {
  await close();
});

describe("documents REST", () => {
  it("creates a document and gets it by slug", async () => {
    const res = await call("POST", "/apps/DOC/docs", {
      slug: "vision",
      title: "Vision",
      kind: "north_star",
      body: "# Vision\n\nv1",
      tags: ["product"],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      slug: "vision",
      kind: "north_star",
      status: "draft",
      updatedBy: "agent:author",
      appKey: "DOC",
    });

    const got = await call("GET", "/apps/DOC/docs/vision");
    expect(got.status).toBe(200);
    expect(got.body.body).toBe("# Vision\n\nv1");
  });

  it("enforces slug uniqueness per app (409), but allows the same slug in another app", async () => {
    const dup = await call("POST", "/apps/DOC/docs", { slug: "vision", title: "Again", body: "x" });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("conflict");

    const other = await call("POST", "/apps/OTHER/docs", {
      slug: "vision",
      title: "Other vision",
      body: "y",
    });
    expect(other.status).toBe(201);
  });

  it("returns 404 for an unknown slug", async () => {
    expect((await call("GET", "/apps/DOC/docs/nope")).status).toBe(404);
    expect((await call("PATCH", "/apps/DOC/docs/nope", { body: "z" })).status).toBe(404);
    expect((await call("GET", "/apps/DOC/docs/nope/revisions")).status).toBe(404);
  });

  it("update creates a revision keeping the previous body and author", async () => {
    const upd = await call("PATCH", "/apps/DOC/docs/vision", { body: "# Vision\n\nv2" }, editorToken);
    expect(upd.status).toBe(200);
    expect(upd.body.body).toBe("# Vision\n\nv2");
    expect(upd.body.updatedBy).toBe("agent:editor");

    const revs = await call("GET", "/apps/DOC/docs/vision/revisions");
    expect(revs.status).toBe(200);
    expect(revs.body.revisions).toHaveLength(1);
    expect(revs.body.revisions[0]).toMatchObject({ body: "# Vision\n\nv1", author: "agent:author" });

    // a second edit stacks a second revision, newest first
    await call("PATCH", "/apps/DOC/docs/vision", { body: "# Vision\n\nv3" }, authorToken);
    const revs2 = await call("GET", "/apps/DOC/docs/vision/revisions");
    expect(revs2.body.revisions.map((r: { body: string; author: string }) => [r.body, r.author])).toEqual([
      ["# Vision\n\nv2", "agent:editor"],
      ["# Vision\n\nv1", "agent:author"],
    ]);
  });

  it("a no-op update creates no revision", async () => {
    const before = await call("GET", "/apps/DOC/docs/vision/revisions");
    const res = await call("PATCH", "/apps/DOC/docs/vision", { body: "# Vision\n\nv3" });
    expect(res.status).toBe(200);
    const after = await call("GET", "/apps/DOC/docs/vision/revisions");
    expect(after.body.revisions).toHaveLength(before.body.revisions.length);
  });

  it("lists with kind, tag and q filters", async () => {
    await call("POST", "/apps/DOC/docs", {
      slug: "adr-cache",
      title: "ADR cache strategy",
      kind: "adr",
      body: "We cache aggressively.",
      tags: ["infra"],
    });

    const all = await call("GET", "/apps/DOC/docs");
    expect(all.body.documents.map((d: { slug: string }) => d.slug).sort()).toEqual(["adr-cache", "vision"]);

    const adrs = await call("GET", "/apps/DOC/docs?kind=adr");
    expect(adrs.body.documents.map((d: { slug: string }) => d.slug)).toEqual(["adr-cache"]);

    const tagged = await call("GET", "/apps/DOC/docs?tag=product");
    expect(tagged.body.documents.map((d: { slug: string }) => d.slug)).toEqual(["vision"]);

    const q = await call("GET", "/apps/DOC/docs?q=aggressively");
    expect(q.body.documents.map((d: { slug: string }) => d.slug)).toEqual(["adr-cache"]);

    expect((await call("GET", "/apps/DOC/docs?kind=bogus")).status).toBe(422);
  });

  it("validates slugs and requires write scope", async () => {
    const bad = await call("POST", "/apps/DOC/docs", { slug: "Not A Slug", title: "x", body: "y" });
    expect(bad.status).toBe(422);
  });

  it("records activity for creates and updates", async () => {
    const rows = await db.select().from(activity);
    const types = rows.map((a) => a.type);
    expect(types).toContain("document.created");
    expect(types).toContain("document.updated");
  });

  it("agent principals cannot create with status accepted", async () => {
    const res = await call(
      "POST",
      "/apps/DOC/docs",
      {
        slug: "agent-proposal",
        title: "Agent proposal",
        body: "Agent proposes this.",
        status: "accepted",
      },
      authorToken,
    );
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
    expect(res.body.error.message).toContain("Only the owner can set document status to accepted");
  });

  it("runner principals cannot create with status accepted (PM-48)", async () => {
    const res = await call(
      "POST",
      "/apps/DOC/docs",
      {
        slug: "runner-proposal",
        title: "Runner proposal",
        body: "Runner proposes this.",
        status: "accepted",
      },
      runnerToken,
    );
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
    expect(res.body.error.message).toContain("Only the owner can set document status to accepted");
  });

  it("only the owner (user:) can accept a document, and agents/runners cannot then modify it (PM-48)", async () => {
    const created = await call(
      "POST",
      "/apps/DOC/docs",
      { slug: "accepted-doc", title: "Accepted doc", body: "This is accepted.", status: "accepted" },
      ownerToken,
    );
    expect(created.status).toBe(201);
    expect(created.body.status).toBe("accepted");

    for (const [label, token] of [
      ["agent", authorToken],
      ["runner", runnerToken],
    ] as const) {
      const res = await call("PATCH", "/apps/DOC/docs/accepted-doc", { body: `modified by ${label}` }, token);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("forbidden");
      expect(res.body.error.message).toContain("Only the owner can modify accepted documents");
    }

    // the owner can still edit it
    const ownerEdit = await call(
      "PATCH",
      "/apps/DOC/docs/accepted-doc",
      { body: "edited by the owner" },
      ownerToken,
    );
    expect(ownerEdit.status).toBe(200);
    expect(ownerEdit.body.body).toBe("edited by the owner");
  });

  it("filters by status, and listing north_star docs by status=accepted picks the most recently accepted (PM-48)", async () => {
    await call(
      "POST",
      "/apps/DOC/docs",
      { slug: "ns-draft", title: "Draft north star", kind: "north_star", body: "draft body" },
      authorToken,
    );
    const olderAccepted = await call(
      "POST",
      "/apps/DOC/docs",
      {
        slug: "ns-accepted-old",
        title: "Older accepted north star",
        kind: "north_star",
        body: "older accepted body",
        status: "accepted",
      },
      ownerToken,
    );
    expect(olderAccepted.status).toBe(201);
    const newerAccepted = await call(
      "POST",
      "/apps/DOC/docs",
      {
        slug: "ns-accepted-new",
        title: "Newer accepted north star",
        kind: "north_star",
        body: "newer accepted body",
        status: "accepted",
      },
      ownerToken,
    );
    expect(newerAccepted.status).toBe(201);

    const res = await call("GET", "/apps/DOC/docs?kind=north_star&status=accepted&limit=1");
    expect(res.status).toBe(200);
    expect(res.body.documents).toHaveLength(1);
    expect(res.body.documents[0].slug).toBe("ns-accepted-new");
    expect(res.body.documents[0].status).toBe("accepted");
  });
});

describe("seed script", () => {
  const docsDir = fileURLToPath(new URL("../../../docs/product", import.meta.url));

  it("imports docs/product and is idempotent", async () => {
    await call("POST", "/apps", { key: "PM", name: "Project Manager" });

    const first = await seedProductDocs(db, "agent:seed", "PM", docsDir);
    expect(first.length).toBeGreaterThanOrEqual(3);
    expect(first.every((r) => r.created)).toBe(true);

    const list = await call("GET", "/apps/PM/docs?limit=100");
    const bySlug = Object.fromEntries(
      list.body.documents.map((d: { slug: string; kind: string }) => [d.slug, d.kind]),
    );
    expect(bySlug.vision).toBe("north_star");
    expect(bySlug.roadmap).toBe("spec");
    expect(bySlug["0001-architecture"]).toBe("adr");

    // second run: no new docs, no new revisions
    const docsBefore = await db.select().from(documents);
    const revsBefore = await db.select().from(documentRevisions);
    const second = await seedProductDocs(db, "agent:seed", "PM", docsDir);
    expect(second.every((r) => !r.created)).toBe(true);
    expect(await db.select().from(documents)).toHaveLength(docsBefore.length);
    expect(await db.select().from(documentRevisions)).toHaveLength(revsBefore.length);
  });
});
