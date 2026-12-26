# AWS runner infrastructure (`infra/aws/`)

One CloudFormation template — [`pm-runner.template.json`](./pm-runner.template.json) — that the
**owner deploys once** into their AWS account to host Project Manager runners safely.

> **BUILD ONLY.** This repo never touches AWS and nothing here is deployed automatically. CI only
> validates the template statically (cfn-lint + policy assertions, no AWS credentials). Deploying
> the template is an owner action — **it is what creates resources and can incur cost.**

## What it creates

| Resource                                    | Why                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Vercel OIDC provider + deploy role**      | Vercel assumes an AWS role via OpenID Connect — **no long-lived AWS access keys** anywhere. The role may only `Run`/`Start`/`Stop`/`Reboot`/`Terminate`/`Describe` EC2 instances tagged `pm:managed=true`, and may only launch **allow-listed instance types**. Everything else is explicitly denied. |
| **Monthly AWS Budget** (default **50 USD**) | Emails you at 80%. At **100%** it publishes to an SNS topic that triggers a small Lambda which **stops every `pm:managed=true` instance** — a hard brake on spend.                                                                                                                                    |
| **Security group with no inbound rules**    | Runners dial **out** to the control plane; nothing dials in. Ingress is empty; egress is open.                                                                                                                                                                                                        |
| **Runner instance profile**                 | Attached to runner EC2 instances. Grants **only** SSM Parameter Store **reads** under `/pm/runner/*` (where runner tokens live) — no writes, no other parameters.                                                                                                                                     |

## Parameters

| Parameter                | Default                                                       | Notes                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VercelTeamSlug`         | _(required)_                                                  | Vercel → Team Settings → General. Builds the OIDC issuer `https://oidc.vercel.com/<slug>`, audience `https://vercel.com/<slug>`, and subject claim. |
| `VercelProjectName`      | _(required)_                                                  | The Vercel project allowed to assume the role.                                                                                                      |
| `VercelEnvironment`      | `production`                                                  | `production`, `preview`, or `development`.                                                                                                          |
| `OidcProviderThumbprint` | Amazon root CA                                                | SHA-1 thumbprint of the issuer's TLS chain. AWS ignores it for well-known issuers, but the resource requires a value. Verify before relying on it.  |
| **`MonthlyBudgetUsd`**   | **`50`**                                                      | **The hard monthly cost cap in USD.** Email at 80%, auto-stop tagged instances at 100%.                                                             |
| `BudgetAlertEmail`       | _(required)_                                                  | Where budget alerts are sent. You must confirm the SNS/budget email subscription.                                                                   |
| `AllowedInstanceTypes`   | `t3.micro,t3.small,t3.medium,t4g.small,t4g.medium,c7g.medium` | The only instance types the deploy role may launch.                                                                                                 |
| `VpcId`                  | _(required)_                                                  | VPC for the no-inbound security group.                                                                                                              |

> **The budget brake is not instant.** AWS updates actual-cost data a few times a day (it can
> lag up to ~24h), so spend can overshoot the cap before the 100% action fires. The real-time
> guards are in the app (PM-61): a mandatory auto-stop timer on every start, an idle
> auto-poweroff on the runner, and a refusal to start when month-to-date + projected spend
> exceeds the cap. Keep the cap conservative.
>
> **Launches are locked to the runner security group** (no inbound rules) and can't attach SSH
> key pairs — reach instances through SSM, not SSH.

## Deploy — step by step (owner, once)

1. **Pick an account and region.** Use an AWS account dedicated to Project Manager runners. Budgets
   are global; the security group and instances live in your chosen region.

2. **Review the template.** Read `pm-runner.template.json`. It contains **no secrets** and launches
   no instances by itself — it only creates the IAM, budget, SG and instance-profile scaffolding.

3. **Gather parameter values:** your `VercelTeamSlug`, `VercelProjectName`, the `VpcId` to use, a
   `BudgetAlertEmail`, and your desired **monthly cap** (`MonthlyBudgetUsd`, default **50**).

4. **Deploy with the AWS CLI** (or upload the file in the CloudFormation console → _Create stack_):

   ```bash
   aws cloudformation deploy \
     --stack-name pm-runner \
     --template-file infra/aws/pm-runner.template.json \
     --capabilities CAPABILITY_NAMED_IAM \
     --parameter-overrides \
       VercelTeamSlug=your-team \
       VercelProjectName=project-manager \
       VercelEnvironment=production \
       BudgetAlertEmail=you@example.com \
       MonthlyBudgetUsd=50 \
       VpcId=vpc-0123456789abcdef0
   ```

   `CAPABILITY_NAMED_IAM` is required because the template creates named IAM roles.

5. **Confirm the budget email subscription.** AWS sends a confirmation email to `BudgetAlertEmail`;
   you must accept it to receive alerts.

6. **Read the stack outputs** (`aws cloudformation describe-stacks --stack-name pm-runner \
   --query 'Stacks[0].Outputs'`):
   - `VercelDeployRoleArn` — set this as the role Vercel assumes via OIDC (no access keys).
   - `VercelOidcProviderArn` — the identity provider, for reference.
   - `RunnerInstanceProfileArn` — attach to each runner EC2 instance.
   - `RunnerSecurityGroupId` — attach to each runner EC2 instance.
   - `RunnerTokenParameterPrefix` (`/pm/runner/`) — store runner tokens here as SSM **SecureString**
     parameters; only the runner instance role can read them.
   - `MonthlyBudgetName` — the budget to watch in the Budgets console.

7. **Wire up Vercel OIDC.** In Vercel, enable OIDC federation for the project and point it at
   `VercelDeployRoleArn`. No AWS keys are stored in Vercel.

8. **Tag every runner instance `pm:managed=true`** and launch it with the allow-listed instance
   type, the `RunnerInstanceProfileArn`, and the `RunnerSecurityGroupId`. The deploy role **cannot**
   touch instances that lack the tag or use a non-allow-listed type, and the budget auto-stop only
   acts on tagged instances.

## Raising or lowering the cap

Re-run step 4 with a new `MonthlyBudgetUsd` (CloudFormation updates the budget in place), or edit the
budget in the AWS Budgets console. The default is **50 USD/month**.

## How this is validated

- **`cfn-lint`** runs in CI (`.github/workflows/infra.yml`) on every change to this directory — no
  AWS credentials involved.
- **Static policy assertions** live in [`template.test.ts`](./template.test.ts) (package
  `@pm/infra-aws`) and run as part of `pnpm test` / `pnpm validate`. They prove the deploy role
  denies untagged and non-allow-listed instances, that the security group has no inbound rules, and
  that the instance profile only reads `/pm/runner/*`.
