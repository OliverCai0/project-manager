"use server";

/**
 * Server actions for runner remote controls (PM-57): drain, resume, restart, update now. Server
 * actions are public HTTP endpoints, so the owner session is re-checked on every call. They call
 * the same service as POST /api/v1/runners/:name/commands, which itself re-checks `user:` (an
 * agent token calling the HTTP route gets 403; there's no way to reach this action without an
 * owner session to begin with).
 */
import { issueRunnerCommand } from "@pm/api";
import { getDb } from "@pm/db";
import { RunnerCommand } from "@pm/shared";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";

export async function issueRunnerCommandAction(name: string, fd: FormData): Promise<void> {
  const login = await getOwnerLogin();
  if (!login) redirect("/signin");
  const parsed = RunnerCommand.safeParse(fd.get("command"));
  if (!parsed.success) return;
  await issueRunnerCommand(getDb(), `user:${login}`, name, parsed.data);
  revalidatePath("/runners");
}
