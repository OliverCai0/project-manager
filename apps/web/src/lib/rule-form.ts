/**
 * Pure helpers turning the routing-rule <form> into API inputs. Shared by server actions;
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

const TEXT_FIELDS = ["profile", "position", "label", "riskLevel", "appKey"] as const;

export function formValues(fd: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of TEXT_FIELDS) {
    const v = fd.get(k);
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** Build an input object from raw form values. An empty position means "append at the end". */
export function toRuleInput(values: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const str = (k: string) => (values[k] ?? "").trim();

  out.profile = str("profile");
  if (str("position") !== "") out.position = Number(str("position"));
  out.label = str("label") || null;
  out.riskLevel = str("riskLevel") || null;
  out.appKey = str("appKey") || null;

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
