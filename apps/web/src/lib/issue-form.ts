/**
 * Pure helpers turning <form> data into API inputs. Shared by server actions; unit-tested.
 */
import type { ZodError } from "zod";

export type FieldErrors = Partial<Record<string, string>>;

export interface FormState {
  errors?: FieldErrors;
  formError?: string;
  /** Echo of submitted values so the form keeps them after a failed submit. */
  values?: Record<string, string>;
}

const TEXT_FIELDS = [
  "title",
  "description",
  "acceptanceCriteria",
  "state",
  "priority",
  "riskLevel",
  "labels",
  "assignee",
  "parentRef",
] as const;

export function formValues(fd: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of TEXT_FIELDS) {
    const v = fd.get(k);
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function parseLabels(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Build an input object from raw form values.
 * mode "create": empty optional fields are omitted.
 * mode "update": every present field is sent; empty optional text fields become null (clears them).
 */
export function toIssueInput(
  values: Record<string, string>,
  mode: "create" | "update",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const has = (k: string) => k in values;
  const str = (k: string) => (values[k] ?? "").trim();

  if (has("title")) out.title = str("title");
  for (const k of ["description", "acceptanceCriteria", "assignee", "parentRef"] as const) {
    if (!has(k)) continue;
    const v = str(k);
    if (v) out[k] = v;
    else if (mode === "update") out[k] = null;
  }
  if (has("state") && str("state")) out.state = str("state");
  if (has("riskLevel") && str("riskLevel")) out.riskLevel = str("riskLevel");
  if (has("priority") && str("priority") !== "") out.priority = Number(str("priority"));
  if (has("labels")) out.labels = parseLabels(values.labels ?? "");
  return out;
}

export function zodFieldErrors(err: ZodError): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of err.issues) {
    const key = String(issue.path[0] ?? "form");
    if (!errors[key]) errors[key] = issue.message;
  }
  return errors;
}
