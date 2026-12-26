import { stopExpiredInstances } from "@pm/api";
import { getDb } from "@pm/db";
import { NextResponse } from "next/server";
import { getOwnerLogin } from "@/auth";
import { awsInfraSetup } from "@/lib/aws-infra";

export const dynamic = "force-dynamic";

/**
 * Daily backstop (PM-61) invoked by a Vercel cron (see apps/web/vercel.json): stop any cloud
 * runner past its auto-stop timer. A safety net behind the runner's own idle poweroff (PM-60).
 *
 * Auth: Vercel sends `Authorization: Bearer $CRON_SECRET` when CRON_SECRET is set — we require it
 * if present. The signed-in owner may also trigger it manually. No-op when AWS is not configured.
 */
export async function GET(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  const authed = secret ? req.headers.get("authorization") === `Bearer ${secret}` : false;
  if (!authed && !(await getOwnerLogin())) {
    return NextResponse.json({ error: { code: "unauthorized", message: "Not authorized" } }, { status: 401 });
  }

  const { config, client } = awsInfraSetup();
  if (!config || !client) return NextResponse.json({ stopped: [], configured: false });
  const stopped = await stopExpiredInstances(getDb(), client);
  return NextResponse.json({ stopped, configured: true });
}
