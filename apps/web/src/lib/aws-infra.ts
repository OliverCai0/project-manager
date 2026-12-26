import { type AwsInfraConfig, type Ec2Client, fakeEc2Client } from "@pm/api";
import { AWS_DEFAULT_MONTHLY_CAP_USD } from "@pm/shared";

/**
 * Resolves how (and whether) AWS cloud runners are wired for this deployment (PM-61).
 *
 * Three states:
 *  - **real** — `PM_AWS_ROLE_ARN` and `PM_AWS_REGION` are set (the owner deployed PM-59 and opted
 *    in). The real AWS client is used; starts incur real spend, bounded by the cap.
 *  - **sandbox** — not real, and not running on a real cloud deployment (no `VERCEL` env). Covers
 *    local `pnpm dev` and the CI critical E2E server: the page is enabled but every lifecycle call
 *    goes to the in-memory fake client, so there is never real spend. Force on with `PM_AWS_SANDBOX`.
 *  - **unconfigured** — on Vercel with no role ARN set (e.g. production before the owner opts in):
 *    the page shows "AWS not set up" and all actions are disabled.
 */
export interface AwsInfraSetup {
  configured: boolean;
  config: AwsInfraConfig | null;
  client: Ec2Client | null;
}

function capUsd(): number {
  const n = Number(process.env.PM_AWS_MONTHLY_CAP_USD);
  return Number.isFinite(n) && n > 0 ? n : AWS_DEFAULT_MONTHLY_CAP_USD;
}

/**
 * The real EC2 client (PM-59 Vercel OIDC role). Intentionally not implemented in this change —
 * PM-61 is built and tested against the fake client, and the owner has not deployed PM-59 yet, so
 * no real environment reaches this path. Wiring @aws-sdk/client-ec2 here is the PM-59 follow-up;
 * until then, configuring a real role ARN surfaces a clear error rather than silently doing nothing.
 */
function realEc2Client(): Ec2Client {
  const notWired = () => {
    throw new Error(
      "The real AWS EC2 client is not wired yet (PM-59 follow-up). Unset PM_AWS_ROLE_ARN to use the sandbox, or complete the @aws-sdk/client-ec2 integration.",
    );
  };
  return {
    runInstance: notWired,
    stopInstance: notWired,
    terminateInstance: notWired,
  };
}

export function awsInfraSetup(): AwsInfraSetup {
  const roleArn = process.env.PM_AWS_ROLE_ARN?.trim();
  const region = process.env.PM_AWS_REGION?.trim();

  if (roleArn && region) {
    return {
      configured: true,
      config: { region, capUsd: capUsd(), sandbox: false },
      client: realEc2Client(),
    };
  }

  const sandbox = !!process.env.PM_AWS_SANDBOX || !process.env.VERCEL;
  if (sandbox) {
    return {
      configured: true,
      config: { region: region ?? null, capUsd: capUsd(), sandbox: true },
      client: fakeEc2Client(),
    };
  }

  return { configured: false, config: null, client: null };
}
