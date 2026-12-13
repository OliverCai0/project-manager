import type { TokenScope } from "@pm/shared";

/** Who is making a request. `id` is recorded as the actor on every write. */
export interface Principal {
  /** e.g. "user:OliverCai0", "agent:planner", "runner:macbook" */
  id: string;
  kind: "user" | "token";
  scopes: TokenScope[];
}

export function hasScope(p: Principal, scope: TokenScope): boolean {
  return p.scopes.includes("admin") || p.scopes.includes(scope);
}
