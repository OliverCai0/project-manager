"use server";

/**
 * Server actions for AWS cloud runners (PM-61): start, stop and terminate. Server actions are
 * public HTTP endpoints, so the owner session is re-checked on every call; they call the same
 * services as POST /api/v1/infra/*, which themselves re-check `user:` (so an agent token hitting
 * the HTTP route gets 403). Every start is a two-step confirmation: the page first renders a
 * confirmation panel showing the hourly cost (via `?confirm=` query params), and only this action
 * — reached from the explicit "Confirm start" button — actually launches anything.
 */
import { ApiError, startInstance, stopInstance, terminateInstance } from "@pm/api";
import { getDb } from "@pm/db";
import { StartInstanceInput } from "@pm/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";
import { awsInfraSetup } from "@/lib/aws-infra";

/** Confirm + launch. Expects the type, timer and (optional) name chosen in the review step. */
export async function startInstanceAction(fd: FormData): Promise<void> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  const { config, client } = awsInfraSetup();
  if (!config || !client) redirect("/infra?error=not_configured");

  const name = fd.get("name");
  const parsed = StartInstanceInput.safeParse({
    instanceType: fd.get("instanceType"),
    autoStopHours: Number(fd.get("autoStopHours")),
    name: typeof name === "string" && name.trim() ? name.trim() : undefined,
  });
  if (!parsed.success) redirect("/infra?error=invalid");

  try {
    await startInstance(getDb(), `user:${login}`, client, config, parsed.data);
  } catch (e) {
    const code = e instanceof ApiError ? e.code : "start_failed";
    redirect(`/infra?error=${encodeURIComponent(code)}`);
  }
  revalidatePath("/infra");
  redirect("/infra");
}

export async function stopInstanceAction(instanceId: string): Promise<void> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  const { client } = awsInfraSetup();
  if (!client) redirect("/infra?error=not_configured");
  await stopInstance(getDb(), `user:${login}`, client, instanceId);
  revalidatePath("/infra");
}

export async function terminateInstanceAction(instanceId: string): Promise<void> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  const { client } = awsInfraSetup();
  if (!client) redirect("/infra?error=not_configured");
  await terminateInstance(getDb(), `user:${login}`, client, instanceId);
  revalidatePath("/infra");
}
