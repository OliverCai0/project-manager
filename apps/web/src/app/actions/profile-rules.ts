"use server";

/**
 * Server actions for routing-rule writes from the settings UI. Server actions are public HTTP
 * endpoints, so every action re-checks the owner session. They call the same services as the API,
 * so validation and activity logging (actor = user:<login>) are identical.
 */
import { ApiError, createProfileRule, updateProfileRule } from "@pm/api";
import { getDb } from "@pm/db";
import { CreateProfileRuleInput, UpdateProfileRuleInput } from "@pm/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { type FormState, formValues, toRuleInput, zodFieldErrors } from "@/lib/rule-form";

async function requireActor(): Promise<string> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  return `user:${login}`;
}

function apiErrorState(err: unknown, values?: Record<string, string>): FormState {
  if (err instanceof ApiError) return { formError: err.message, values };
  throw err;
}

export async function createRuleAction(_prev: FormState, fd: FormData): Promise<FormState> {
  const actor = await requireActor();
  const values = formValues(fd);
  const parsed = CreateProfileRuleInput.safeParse(toRuleInput(values));
  if (!parsed.success) return { errors: zodFieldErrors(parsed.error), values };
  try {
    await createProfileRule(getDb(), actor, parsed.data);
  } catch (err) {
    return apiErrorState(err, values);
  }
  revalidatePath("/settings");
  redirect("/settings");
}

export async function updateRuleAction(id: string, _prev: FormState, fd: FormData): Promise<FormState> {
  const actor = await requireActor();
  const values = formValues(fd);
  const parsed = UpdateProfileRuleInput.safeParse(toRuleInput(values));
  if (!parsed.success) return { errors: zodFieldErrors(parsed.error), values };
  try {
    await updateProfileRule(getDb(), actor, id, parsed.data);
  } catch (err) {
    return apiErrorState(err, values);
  }
  revalidatePath("/settings");
  redirect("/settings");
}
