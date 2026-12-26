import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Static assertions over the CloudFormation template. These run in CI with no AWS credentials
// (alongside cfn-lint, which validates the template structurally). They prove the acceptance
// criteria for PM-59: the deploy role denies actions on untagged instances and non-allow-listed
// instance types, the security group has no inbound rules, and the instance profile reads only
// SSM parameters under /pm/runner/*.

const template = JSON.parse(
  readFileSync(fileURLToPath(new URL("./pm-runner.template.json", import.meta.url)), "utf8"),
) as any;

const LIFECYCLE_ACTIONS = [
  "ec2:StartInstances",
  "ec2:StopInstances",
  "ec2:RebootInstances",
  "ec2:TerminateInstances",
];

/** Coerce a value that may be a plain string or an intrinsic ({"Fn::Sub"}/{"Ref"}) to text. */
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj["Fn::Sub"] === "string") return obj["Fn::Sub"];
    if (typeof obj.Ref === "string") return obj.Ref;
  }
  return JSON.stringify(value);
}

function arr<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function resourcesOfType(type: string): any[] {
  return Object.values(template.Resources as Record<string, any>).filter((r) => r.Type === type);
}

/** Inline policy statements for a role, flattened across its inline policies. */
function roleStatements(logicalId: string): any[] {
  const role = (template.Resources as Record<string, any>)[logicalId];
  expect(role, `${logicalId} resource`).toBeTruthy();
  return arr(role.Properties.Policies).flatMap((p: any) => arr(p.PolicyDocument.Statement));
}

function hasAction(stmt: any, action: string): boolean {
  return arr(stmt.Action).includes(action);
}

describe("template is well-formed", () => {
  it("parses and declares the CloudFormation format version", () => {
    expect(template.AWSTemplateFormatVersion).toBe("2010-09-09");
    expect(Object.keys(template.Resources).length).toBeGreaterThan(0);
  });

  it("contains no long-lived AWS credentials (OIDC only)", () => {
    expect(resourcesOfType("AWS::IAM::User")).toHaveLength(0);
    expect(resourcesOfType("AWS::IAM::AccessKey")).toHaveLength(0);
    expect(resourcesOfType("AWS::IAM::OIDCProvider")).toHaveLength(1);
  });
});

describe("Vercel OIDC deploy role trust", () => {
  const provider = resourcesOfType("AWS::IAM::OIDCProvider")[0];
  const trust = text((template.Resources as any).VercelDeployRole.Properties.AssumeRolePolicyDocument);

  it("federates the Vercel OIDC issuer, not AWS keys", () => {
    expect(text(provider.Properties.Url)).toContain("oidc.vercel.com");
    expect(trust).toContain("sts:AssumeRoleWithWebIdentity");
    // the OIDC provider resource is the federated principal
    expect(trust).toContain("VercelOidcProvider");
  });

  it("constrains both the audience and subject claims", () => {
    expect(trust).toContain(":aud");
    expect(trust).toContain(":sub");
    // subject is pinned to a specific team/project/environment, not a wildcard
    expect(trust).toContain("project:");
    expect(trust).toContain("VercelProjectName");
    expect(trust).toContain("environment:");
    expect(trust).toContain("VercelEnvironment");
    expect(trust).not.toContain("*");
  });
});

describe("deploy role EC2 policy denies untagged / non-allow-listed", () => {
  const statements = roleStatements("VercelDeployRole");

  it("allows instance lifecycle only when pm:managed=true", () => {
    const allow = statements.find(
      (s) => s.Effect === "Allow" && LIFECYCLE_ACTIONS.every((a) => hasAction(s, a)),
    );
    expect(allow, "lifecycle allow statement").toBeTruthy();
    expect(allow.Condition.StringEquals["ec2:ResourceTag/pm:managed"]).toBe("true");
    expect(text(allow.Resource)).toContain(":instance/");
    expect(text(allow.Resource)).not.toBe("*");
  });

  it("every lifecycle Allow is tag-scoped to an instance ARN (no blanket grant)", () => {
    const lifecycleAllows = statements.filter(
      (s) => s.Effect === "Allow" && LIFECYCLE_ACTIONS.some((a) => hasAction(s, a)),
    );
    expect(lifecycleAllows.length).toBeGreaterThan(0);
    for (const s of lifecycleAllows) {
      expect(s.Condition?.StringEquals?.["ec2:ResourceTag/pm:managed"]).toBe("true");
      expect(text(s.Resource)).not.toBe("*");
    }
  });

  it("explicitly denies lifecycle actions on instances that are not pm:managed=true", () => {
    const deny = statements.find(
      (s) =>
        s.Effect === "Deny" &&
        LIFECYCLE_ACTIONS.every((a) => hasAction(s, a)) &&
        s.Condition?.StringNotEquals?.["ec2:ResourceTag/pm:managed"] === "true",
    );
    expect(deny, "deny-untagged-lifecycle statement").toBeTruthy();
  });

  it("allows RunInstances only for allow-listed types and only when tagged", () => {
    const run = statements.find(
      (s) =>
        s.Effect === "Allow" && hasAction(s, "ec2:RunInstances") && text(s.Resource).includes(":instance/"),
    );
    expect(run, "run-instances allow on instance ARN").toBeTruthy();
    expect(run.Condition.StringEquals["ec2:InstanceType"]).toEqual({ Ref: "AllowedInstanceTypes" });
    expect(run.Condition.StringEquals["aws:RequestTag/pm:managed"]).toBe("true");
  });

  it("explicitly denies RunInstances for non-allow-listed instance types", () => {
    const deny = statements.find(
      (s) =>
        s.Effect === "Deny" &&
        hasAction(s, "ec2:RunInstances") &&
        s.Condition?.StringNotEquals?.["ec2:InstanceType"] !== undefined,
    );
    expect(deny, "deny-non-allow-listed-type statement").toBeTruthy();
    expect(deny.Condition.StringNotEquals["ec2:InstanceType"]).toEqual({ Ref: "AllowedInstanceTypes" });
  });

  it("explicitly denies RunInstances when the pm:managed tag is not set to true", () => {
    const deny = statements.find(
      (s) =>
        s.Effect === "Deny" &&
        hasAction(s, "ec2:RunInstances") &&
        s.Condition?.StringNotEquals?.["aws:RequestTag/pm:managed"] === "true",
    );
    expect(deny, "deny-untagged-run statement").toBeTruthy();
  });

  it("never grants RunInstances on an instance ARN without the type + tag conditions", () => {
    const runOnInstance = statements.filter(
      (s) =>
        s.Effect === "Allow" && hasAction(s, "ec2:RunInstances") && text(s.Resource).includes(":instance/"),
    );
    for (const s of runOnInstance) {
      expect(s.Condition?.StringEquals?.["ec2:InstanceType"]).toBeDefined();
      expect(s.Condition?.StringEquals?.["aws:RequestTag/pm:managed"]).toBe("true");
    }
  });

  it('grants no ec2:* wildcard and no Allow on Resource "*" for mutating actions', () => {
    for (const s of statements) {
      if (s.Effect !== "Allow") continue;
      const actions = arr(s.Action).map(String);
      expect(actions).not.toContain("ec2:*");
      expect(actions).not.toContain("*");
      const mutates = actions.some((a) => LIFECYCLE_ACTIONS.includes(a) || a === "ec2:RunInstances");
      if (mutates) {
        expect(text(s.Resource)).not.toBe("*");
      }
    }
  });
});

describe("deploy role can only launch into the no-inbound runner security group", () => {
  const statements = roleStatements("VercelDeployRole");
  const RUNNER_SG = "security-group/${RunnerSecurityGroup.GroupId}";

  it("allows RunInstances on the runner security group only (no security-group/* wildcard, no key pairs)", () => {
    const supporting = statements.find((s) => s.Sid === "RunInstancesSupportingResources");
    expect(supporting).toBeTruthy();
    const res = arr(supporting.Resource).map(text);
    expect(res.some((r) => r.endsWith(RUNNER_SG))).toBe(true);
    expect(res.some((r) => r.endsWith("security-group/*"))).toBe(false);
    expect(res.some((r) => r.includes("key-pair/"))).toBe(false);
  });

  it("explicitly denies RunInstances with any other security group or a key pair", () => {
    const deny = statements.find((s) => s.Sid === "DenyRunInstancesWithOtherSecurityGroups");
    expect(deny?.Effect).toBe("Deny");
    expect(hasAction(deny, "ec2:RunInstances")).toBe(true);
    const notRes = arr(deny.NotResource).map(text);
    expect(notRes.some((r) => r.endsWith(RUNNER_SG))).toBe(true);
    expect(notRes.some((r) => r.includes("security-group/*"))).toBe(false);
    expect(notRes.some((r) => r.includes("key-pair/"))).toBe(false);
  });
});

describe("runner instance profile reads only SSM /pm/runner/*", () => {
  const statements = roleStatements("RunnerInstanceRole");

  it("is assumable by EC2", () => {
    const trust = (template.Resources as any).RunnerInstanceRole.Properties.AssumeRolePolicyDocument;
    expect(trust.Statement[0].Principal.Service).toBe("ec2.amazonaws.com");
  });

  it("grants only read-only SSM actions", () => {
    const actions = statements.flatMap((s) => arr(s.Action).map(String));
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      expect(a.startsWith("ssm:Get")).toBe(true);
    }
    // no writes, no wildcards
    expect(actions).not.toContain("ssm:PutParameter");
    expect(actions).not.toContain("ssm:*");
  });

  it("is scoped to the /pm/runner/* parameter path", () => {
    for (const s of statements) {
      expect(text(s.Resource)).toContain(":parameter/pm/runner/*");
    }
  });

  it("is attached via an instance profile", () => {
    const profiles = resourcesOfType("AWS::IAM::InstanceProfile");
    expect(profiles).toHaveLength(1);
    expect(profiles[0].Properties.Roles).toContainEqual({ Ref: "RunnerInstanceRole" });
  });
});

describe("runner security group has no inbound rules", () => {
  const groups = resourcesOfType("AWS::EC2::SecurityGroup");

  it("declares exactly one security group with an empty ingress list", () => {
    expect(groups).toHaveLength(1);
    const ingress = groups[0].Properties.SecurityGroupIngress;
    expect(Array.isArray(ingress)).toBe(true);
    expect(ingress).toHaveLength(0);
  });

  it("declares no standalone ingress-rule resources", () => {
    expect(resourcesOfType("AWS::EC2::SecurityGroupIngress")).toHaveLength(0);
  });

  it("still allows egress so runners can dial out", () => {
    expect(arr(groups[0].Properties.SecurityGroupEgress).length).toBeGreaterThan(0);
  });
});

describe("monthly budget cap stops tagged instances at 100%", () => {
  const budgets = resourcesOfType("AWS::Budgets::Budget");

  it("defaults the cap parameter to 50 USD and uses it as the monthly limit", () => {
    expect(template.Parameters.MonthlyBudgetUsd.Default).toBe(50);
    expect(budgets).toHaveLength(1);
    const budget = budgets[0].Properties.Budget;
    expect(budget.BudgetType).toBe("COST");
    expect(budget.TimeUnit).toBe("MONTHLY");
    expect(budget.BudgetLimit.Unit).toBe("USD");
    expect(budget.BudgetLimit.Amount).toEqual({ Ref: "MonthlyBudgetUsd" });
  });

  it("notifies an SNS topic at 100% of actual spend", () => {
    const notifications = budgets[0].Properties.NotificationsWithSubscribers;
    const breach = notifications.find(
      (n: any) => n.Notification.Threshold === 100 && n.Notification.NotificationType === "ACTUAL",
    );
    expect(breach, "100% ACTUAL notification").toBeTruthy();
    const snsSub = arr(breach.Subscribers).find((s: any) => s.SubscriptionType === "SNS");
    expect(snsSub, "SNS subscriber on the 100% notification").toBeTruthy();
    expect(snsSub.Address).toEqual({ Ref: "BudgetBreachTopic" });
  });

  it("drives a Lambda that may stop only pm:managed=true instances", () => {
    const subs = resourcesOfType("AWS::SNS::Subscription");
    expect(subs.some((s) => s.Properties.Protocol === "lambda")).toBe(true);

    const stopStatements = roleStatements("StopManagedInstancesRole");
    const stop = stopStatements.find((s) => hasAction(s, "ec2:StopInstances"));
    expect(stop, "ec2:StopInstances grant").toBeTruthy();
    expect(stop.Condition.StringEquals["ec2:ResourceTag/pm:managed"]).toBe("true");
    expect(text(stop.Resource)).not.toBe("*");
  });
});
