/**
 * Pure helpers turning the agent-profile <form> into API inputs. Shared by server actions;
 * unit-tested.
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
  "name",
  "model",
  "maxAgentMinutes",
  "reviewerModel",
  "extraDisallowedTools",
  "active",
] as const;

export function formValues(fd: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of TEXT_FIELDS) {
    const v = fd.get(k);
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function parseToolList(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Build an input object from raw form values. `name` is only sent on create (immutable after).
 * `active` comes from a checkbox paired with a hidden "false" fallback (see ProfileForm), so it's
 * always present in the submitted FormData.
 */
export function toProfileInput(
  values: Record<string, string>,
  mode: "create" | "update",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const str = (k: string) => (values[k] ?? "").trim();

  if (mode === "create") out.name = str("name");
  out.model = str("model");
  if (str("maxAgentMinutes") !== "") out.maxAgentMinutes = Number(str("maxAgentMinutes"));
  out.reviewerModel = str("reviewerModel") || null;
  out.extraDisallowedTools = parseToolList(values.extraDisallowedTools ?? "");
  out.active = str("active") === "true";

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
