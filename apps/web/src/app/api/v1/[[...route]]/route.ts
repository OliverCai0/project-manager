import { createApi } from "@pm/api";
import { getDb } from "@pm/db";
import { getOwnerLogin } from "@/auth";

export const dynamic = "force-dynamic";
// Headroom for the run-events SSE stream, which closes itself after ~25s and lets
// EventSource reconnect. 60s is within the Vercel Hobby limit.
export const maxDuration = 60;

const api = createApi({
  getDb,
  basePath: "/api/v1",
  // Browser requests from the signed-in owner get full access; agents use Bearer tokens.
  getSessionPrincipal: async () => {
    const login = await getOwnerLogin();
    return login ? { id: `user:${login}`, kind: "user", scopes: ["admin"] } : null;
  },
});

const handler = (req: Request) => api.fetch(req);

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const PUT = handler;
export const DELETE = handler;
