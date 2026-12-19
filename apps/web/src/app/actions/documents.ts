"use server";

import { ApiError, createDocument, updateDocument } from "@pm/api";
import { getDb } from "@pm/db";
import { CreateDocumentInput, UpdateDocumentInput } from "@pm/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { type FormState, formValues, toDocumentInput, zodFieldErrors } from "@/lib/doc-form";

async function requireActor(): Promise<string> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  return `user:${login}`;
}

function apiErrorState(err: unknown, values?: Record<string, string>): FormState {
  if (err instanceof ApiError) {
    return { formError: err.message, values };
  }
  throw err;
}

export async function createDocAction(appKey: string, _prev: FormState, fd: FormData): Promise<FormState> {
  const actor = await requireActor();
  const values = formValues(fd);
  const parsed = CreateDocumentInput.safeParse(toDocumentInput(values, "create"));
  if (!parsed.success) return { errors: zodFieldErrors(parsed.error), values };
  let slug: string;
  try {
    slug = (await createDocument(getDb(), actor, appKey, parsed.data)).slug;
  } catch (err) {
    return apiErrorState(err, values);
  }
  revalidatePath(`/apps/${appKey}/docs`);
  redirect(`/apps/${appKey}/docs/${slug}`);
}

export async function updateDocAction(
  appKey: string,
  slug: string,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const actor = await requireActor();
  const values = formValues(fd);
  const parsed = UpdateDocumentInput.safeParse(toDocumentInput(values, "update"));
  if (!parsed.success) return { errors: zodFieldErrors(parsed.error), values };
  try {
    await updateDocument(getDb(), actor, appKey, slug, parsed.data);
  } catch (err) {
    return apiErrorState(err, values);
  }
  revalidatePath(`/apps/${appKey}/docs/${slug}`);
  revalidatePath(`/apps/${appKey}/docs`);
  redirect(`/apps/${appKey}/docs/${slug}`);
}
