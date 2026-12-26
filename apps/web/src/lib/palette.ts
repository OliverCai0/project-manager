/**
 * Pure result-building for the command palette (PM-8). Unit-tested; the component only renders
 * these and handles keys/fetching.
 */
export interface PaletteApp {
  key: string;
  name: string;
}

export interface PaletteIssue {
  ref: string;
  title: string;
  state: string;
}

export interface PaletteResult {
  id: string;
  kind: "issue" | "create" | "nav";
  label: string;
  hint?: string;
  href: string;
}

const REF_RE = /^([a-z][a-z0-9]*)-(\d+)$/i;

/** A query that looks like an issue ref ("pm-12") → normalized "PM-12", else null. */
export function parseRef(query: string): string | null {
  const m = REF_RE.exec(query.trim());
  return m?.[1] && m[2] ? `${m[1].toUpperCase()}-${Number(m[2])}` : null;
}

export function navCommands(apps: PaletteApp[]): PaletteResult[] {
  const global: PaletteResult[] = [
    { id: "nav:home", kind: "nav", label: "All issues", href: "/" },
    { id: "nav:inbox", kind: "nav", label: "Inbox", href: "/inbox" },
    { id: "nav:digest", kind: "nav", label: "Daily digest", href: "/digest" },
    { id: "nav:metrics", kind: "nav", label: "Metrics", href: "/metrics" },
    { id: "nav:alerts", kind: "nav", label: "Alerts", href: "/alerts" },
    { id: "nav:runners", kind: "nav", label: "Runners", href: "/runners" },
    { id: "nav:settings", kind: "nav", label: "Settings", href: "/settings" },
    { id: "nav:tokens", kind: "nav", label: "API tokens", href: "/settings/tokens" },
  ];
  const perApp = apps.flatMap((a) => [
    {
      id: `nav:${a.key}:board`,
      kind: "nav" as const,
      label: `${a.name} board`,
      hint: a.key,
      href: `/apps/${a.key}/board`,
    },
    {
      id: `nav:${a.key}:chat`,
      kind: "nav" as const,
      label: `${a.name} chat`,
      hint: a.key,
      href: `/apps/${a.key}/chat`,
    },
    {
      id: `nav:${a.key}:docs`,
      kind: "nav" as const,
      label: `${a.name} docs`,
      hint: a.key,
      href: `/apps/${a.key}/docs`,
    },
  ]);
  return [...global, ...perApp];
}

/**
 * Ordered results: an exact ref jump first, then matching issues, then "create issue" (one per
 * app, prefilled with the query as the title), then matching navigation commands.
 */
export function buildResults(query: string, apps: PaletteApp[], issues: PaletteIssue[]): PaletteResult[] {
  const q = query.trim();
  const lower = q.toLowerCase();
  const out: PaletteResult[] = [];
  const seen = new Set<string>();
  const push = (r: PaletteResult) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    out.push(r);
  };

  const ref = parseRef(q);
  if (ref) {
    const hit = issues.find((i) => i.ref === ref);
    push({
      id: `issue:${ref}`,
      kind: "issue",
      label: hit ? hit.title : `Go to ${ref}`,
      hint: ref,
      href: `/issues/${ref}`,
    });
  }
  for (const i of issues) {
    push({
      id: `issue:${i.ref}`,
      kind: "issue",
      label: i.title,
      hint: `${i.ref} · ${i.state.replace("_", " ")}`,
      href: `/issues/${i.ref}`,
    });
  }
  for (const a of apps) {
    const title = q && !ref ? q : "";
    push({
      id: `create:${a.key}`,
      kind: "create",
      label: title ? `Create issue “${title}”` : "Create issue",
      hint: a.key,
      href: `/apps/${a.key}/issues/new${title ? `?title=${encodeURIComponent(title)}` : ""}`,
    });
  }
  for (const n of navCommands(apps)) {
    if (!lower || n.label.toLowerCase().includes(lower)) push(n);
  }
  return out;
}
