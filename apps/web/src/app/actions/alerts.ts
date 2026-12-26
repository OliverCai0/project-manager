"use server";

/**
 * Server action: run an alert check now (PM-55). Server actions are public HTTP endpoints, so the
 * owner session is re-checked. Same service as the scheduled `POST /api/v1/alerts/check`.
 */
import { checkAlerts, notifierFromEnv } from "@pm/api";
import { getDb } from "@pm/db";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getOwnerLogin } from "@/auth";

export async function runAlertCheckAction(): Promise<void> {
  if (!(await getOwnerLogin())) redirect("/signin");
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  const proto = h.get("x-forwarded-proto") ?? "https";
  const baseUrl = process.env.PM_PUBLIC_URL ?? (host ? `${proto}://${host}` : undefined);
  await checkAlerts(getDb(), { notify: notifierFromEnv(), baseUrl });
  revalidatePath("/alerts");
}
