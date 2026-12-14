"use server";

/**
 * Server actions for issue writes from the UI. Server actions are public HTTP endpoints,
 * so every action re-checks the owner session. They call the same services as the API,
 * so validation and activity logging (actor = user:<login>) are identical.
 */
import { ApiError, addComment, createIssue, updateIssue } from "@pm/api";
import { getDb } from "@pm/db";
import { CreateCommentInput, CreateIssueInput, IssueState, UpdateIssueInput } from "@pm/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { type FormState, formValues, toIssueInput, zodFieldErrors } from "@/lib/issue-form";

async function requireActor(): Promise<string> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  return `user:${login}`;
}

function apiErrorState(err: unknown, values?: Record<string, string>): FormState {
  if (err instanceof ApiError) {
    const field = err.message.toLowerCase().includes("parent") ? "parentRef" : undefined;
    return field ? { errors: { [field]: err.message }, values } : { formError: err.message, values };
  }
  throw err;
}

export async function createIssueAction(appKey: string, _prev: FormState, fd: FormData): Promise<FormState> {
  const actor = await requireActor();
  const values = formValues(fd);
  const parsed = CreateIssueInput.safeParse(toIssueInput(values, "create"));
  if (!parsed.success) return { errors: zodFieldErrors(parsed.error), values };
  let ref: string;
  try {
    ref = (await createIssue(getDb(), actor, appKey, parsed.data)).ref;
  } catch (err) {
    return apiErrorState(err, values);
  }
  revalidatePath("/");
  redirect(`/issues/${ref}`);
}

export async function updateIssueAction(ref: string, _prev: FormState, fd: FormData): Promise<FormState> {
  const actor = await requireActor();
  const values = formValues(fd);
  const parsed = UpdateIssueInput.safeParse(toIssueInput(values, "update"));
  if (!parsed.success) return { errors: zodFieldErrors(parsed.error), values };
  try {
    await updateIssue(getDb(), actor, ref, parsed.data);
  } catch (err) {
    return apiErrorState(err, values);
  }
  revalidatePath(`/issues/${ref}`);
  revalidatePath("/");
  redirect(`/issues/${ref}`);
}

/** Quick state change from the detail page. */
export async function setIssueStateAction(ref: string, fd: FormData): Promise<void> {
  const actor = await requireActor();
  const state = IssueState.safeParse(fd.get("state"));
  if (!state.success) return;
  await updateIssue(getDb(), actor, ref, { state: state.data });
  revalidatePath(`/issues/${ref}`);
  revalidatePath("/");
}

export async function addCommentAction(ref: string, _prev: FormState, fd: FormData): Promise<FormState> {
  const actor = await requireActor();
  const body = typeof fd.get("body") === "string" ? String(fd.get("body")).trim() : "";
  const parsed = CreateCommentInput.safeParse({ body });
  if (!parsed.success) return { errors: { body: "Comment can't be empty" }, values: { body } };
  try {
    await addComment(getDb(), actor, ref, parsed.data);
  } catch (err) {
    return apiErrorState(err, { body });
  }
  revalidatePath(`/issues/${ref}`);
  return {};
}
