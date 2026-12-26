"use server";

/**
 * Server actions for agent-profile writes from the settings UI. Server actions are public HTTP
 * endpoints, so every action re-checks the owner session. They call the same services as the API,
 * so validation and activity logging (actor = user:<login>) are identical.
 */
import { ApiError, createAgentProfile, updateAgentProfile } from "@pm/api";
import { getDb } from "@pm/db";
import { CreateAgentProfileInput, UpdateAgentProfileInput } from "@pm/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { type FormState, formValues, toProfileInput, zodFieldErrors } from "@/lib/profile-form";

async function requireActor(): Promise<string> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  return `user:${login}`;
}

function apiErrorState(err: unknown, values?: Record<string, string>): FormState {
  if (err instanceof ApiError) return { formError: err.message, values };
  throw err;
}

export async function createProfileAction(_prev: FormState, fd: FormData): Promise<FormState> {
  const actor = await requireActor();
  const values = formValues(fd);
  const parsed = CreateAgentProfileInput.safeParse(toProfileInput(values, "create"));
  if (!parsed.success) return { errors: zodFieldErrors(parsed.error), values };
  try {
    await createAgentProfile(getDb(), actor, parsed.data);
  } catch (err) {
    return apiErrorState(err, values);
  }
  revalidatePath("/settings");
  redirect("/settings");
}

export async function updateProfileAction(name: string, _prev: FormState, fd: FormData): Promise<FormState> {
  const actor = await requireActor();
  const values = formValues(fd);
  const parsed = UpdateAgentProfileInput.safeParse(toProfileInput(values, "update"));
  if (!parsed.success) return { errors: zodFieldErrors(parsed.error), values };
  try {
    await updateAgentProfile(getDb(), actor, name, parsed.data);
  } catch (err) {
    return apiErrorState(err, values);
  }
  revalidatePath("/settings");
  redirect("/settings");
}
