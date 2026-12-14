"use server";

/**
 * Server action for the global runner pause switch. Server actions are public HTTP endpoints,
 * so the owner session is re-checked on every call. It calls the same service as
 * PUT /api/v1/settings/pause, so activity logging (actor = user:<login>) is identical.
 */
import { setPauseState } from "@pm/api";
import { getDb } from "@pm/db";
import { SetPauseInput } from "@pm/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";

export async function setPauseAction(fd: FormData): Promise<void> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  const reason = fd.get("reason");
  const parsed = SetPauseInput.safeParse({
    paused: fd.get("paused") === "true",
    reason: typeof reason === "string" && reason.trim() ? reason.trim() : undefined,
  });
  if (!parsed.success) return;
  await setPauseState(getDb(), `user:${login}`, parsed.data);
  revalidatePath("/runners");
  revalidatePath("/");
}
