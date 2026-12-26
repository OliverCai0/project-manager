"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildResults, type PaletteApp, type PaletteIssue, parseRef } from "@/lib/palette";

/**
 * ⌘K / Ctrl+K command palette (PM-8): jump to an issue by ref or title, create an issue, or go to
 * any page. Mounted once in the root layout for signed-in owners; on touch devices the header's
 * Search button (PaletteButton) opens it. Data comes from the same session-authenticated API.
 */
export const OPEN_PALETTE_EVENT = "pm:open-palette";

/** Header button that opens the palette (for phones, where there's no ⌘K). */
export function PaletteButton() {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}
      className="text-sm text-neutral-400 hover:text-neutral-100"
    >
      Search{" "}
      <kbd className="ml-1 hidden rounded border border-neutral-700 px-1 text-[10px] sm:inline">⌘K</kbd>
    </button>
  );
}
export function CommandPalette({ apps }: { apps: PaletteApp[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [issues, setIssues] = useState<PaletteIssue[]>([]);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    setQuery("");
    setIssues([]);
    setActive(0);
  }, []);

  // Global shortcut.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // Debounced issue search across apps (title/description full-text, plus an exact ref lookup).
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setIssues([]);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const ref = parseRef(q);
        const lists = await Promise.all(
          apps.map(async (a) => {
            const r = await fetch(`/api/v1/apps/${a.key}/issues?q=${encodeURIComponent(q)}&limit=8`, {
              signal: ctrl.signal,
            });
            return r.ok ? ((await r.json()) as { issues: PaletteIssue[] }).issues : [];
          }),
        );
        let found = lists.flat();
        if (ref && !found.some((i) => i.ref === ref)) {
          const r = await fetch(`/api/v1/issues/${ref}`, { signal: ctrl.signal });
          if (r.ok) found = [(await r.json()) as PaletteIssue, ...found];
        }
        setIssues(found.slice(0, 12));
        setActive(0);
      } catch {
        // aborted or offline — keep the previous results
      }
    }, 150);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [query, open, apps]);

  const results = useMemo(() => buildResults(query, apps, issues), [query, apps, issues]);

  const go = (href: string) => {
    close();
    router.push(href);
  };

  return (
    <>
      {open ? (
        <div className="fixed inset-0 z-50 flex items-start justify-center px-3 pt-[12vh]">
          <button
            type="button"
            aria-label="Close command palette"
            tabIndex={-1}
            onClick={close}
            className="absolute inset-0 cursor-default bg-black/60"
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            className="relative w-full max-w-lg overflow-hidden rounded-xl border border-neutral-700 bg-neutral-950 shadow-2xl"
          >
            <input
              ref={inputRef}
              aria-label="Search issues and commands"
              placeholder="Search issues, type a ref like PM-12, or a command…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") close();
                else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActive((i) => Math.min(i + 1, results.length - 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((i) => Math.max(i - 1, 0));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  const r = results[active];
                  if (r) go(r.href);
                }
              }}
              className="w-full border-b border-neutral-800 bg-transparent px-4 py-3 text-sm text-neutral-100 outline-none placeholder:text-neutral-600"
            />
            <ul aria-label="Results" className="max-h-[60vh] overflow-y-auto py-1">
              {results.map((r, i) => (
                <li key={r.id}>
                  <button
                    type="button"
                    data-testid={`palette-${r.id}`}
                    aria-current={i === active ? "true" : undefined}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => go(r.href)}
                    className={`flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm ${
                      i === active ? "bg-neutral-800 text-neutral-100" : "text-neutral-300"
                    }`}
                  >
                    <span className="w-12 shrink-0 text-[10px] uppercase tracking-wide text-neutral-500">
                      {r.kind === "issue" ? "issue" : r.kind === "create" ? "new" : "go"}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{r.label}</span>
                    {r.hint ? (
                      <span className="shrink-0 font-mono text-[11px] text-neutral-500">{r.hint}</span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </>
  );
}
