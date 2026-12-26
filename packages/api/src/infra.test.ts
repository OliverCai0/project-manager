/**
 * AWS cloud runners (PM-61): start/stop/terminate with spend guardrails, built against a fake EC2
 * client. Covers the acceptance criteria — start refused without a timer / for non-allow-listed
 * types / over the cap; only `user:` principals can start/stop (agent tokens get 403); the daily
 * backstop stops expired-timer instances.
 */
import { apiTokens, cloudInstances, type Db, generateToken } from "@pm/db";
import { createTestDb } from "@pm/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Api, createApi } from "./app";
import { type AwsInfraConfig, type Ec2Client, stopExpiredInstances } from "./services/infra";

let db: Db;
let close: () => Promise<void>;
let ownerToken = "";
let agentToken = "";

/** Fake EC2 client that records every call, so tests can assert what AWS was asked to do. */
function recordingClient() {
  const calls = { run: [] as { instanceType: string }[], stop: [] as string[], terminate: [] as string[] };
  let seq = 0;
  const client: Ec2Client = {
    async runInstance(input) {
      seq += 1;
      calls.run.push({ instanceType: input.instanceType });
      return { instanceId: `i-test${seq}` };
    },
    async stopInstance(id) {
      calls.stop.push(id);
    },
    async terminateInstance(id) {
      calls.terminate.push(id);
    },
  };
  return { client, calls };
}

const CONFIG: AwsInfraConfig = { region: "us-east-1", capUsd: 50, sandbox: true };

/** An API wired with a specific AWS config + client (null config = "AWS not set up"). */
function makeApi(config: AwsInfraConfig | null, client: Ec2Client | null): Api {
  return createApi({
    getDb: () => db,
    getAwsInfraConfig: () => config,
    getEc2Client: () => client,
  });
}

function req(api: Api, method: string, path: string, token: string | null, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return api.request(`/api/v1${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// biome-ignore lint/suspicious/noExplicitAny: test helper
const j = (res: Response): Promise<any> => res.json();

beforeAll(async () => {
  ({ db, close } = await createTestDb());
  const owner = generateToken();
  const agent = generateToken();
  await db.insert(apiTokens).values([
    {
      name: "owner",
      principal: "user:e2e-owner",
      tokenHash: owner.hash,
      prefix: owner.prefix,
      scopes: ["read", "write", "admin"],
    },
    {
      name: "agent",
      principal: "agent:worker",
      tokenHash: agent.hash,
      prefix: agent.prefix,
      scopes: ["read", "write"],
    },
  ]);
  ownerToken = owner.token;
  agentToken = agent.token;
});

afterAll(async () => {
  await close();
});

describe("AWS not set up", () => {
  it("reports not configured and refuses a start when there is no config/client", async () => {
    const api = makeApi(null, null);
    const status = await req(api, "GET", "/infra", ownerToken);
    expect(status.status).toBe(200);
    expect(await j(status)).toEqual({ configured: false });

    const start = await req(api, "POST", "/infra/instances", ownerToken, {
      instanceType: "t3.small",
      autoStopHours: 4,
    });
    expect(start.status).toBe(409);
    expect((await j(start)).error.code).toBe("aws_not_configured");
  });
});

describe("start guardrails (fake EC2)", () => {
  it("refuses a start with no timer", async () => {
    const { client } = recordingClient();
    const api = makeApi(CONFIG, client);
    const res = await req(api, "POST", "/infra/instances", ownerToken, { instanceType: "t3.small" });
    expect(res.status).toBe(422);
  });

  it("refuses a timer of 0 or over the 24h max", async () => {
    const { client } = recordingClient();
    const api = makeApi(CONFIG, client);
    expect(
      (await req(api, "POST", "/infra/instances", ownerToken, { instanceType: "t3.small", autoStopHours: 0 }))
        .status,
    ).toBe(422);
    expect(
      (
        await req(api, "POST", "/infra/instances", ownerToken, {
          instanceType: "t3.small",
          autoStopHours: 25,
        })
      ).status,
    ).toBe(422);
  });

  it("refuses a non-allow-listed instance type", async () => {
    const { client, calls } = recordingClient();
    const api = makeApi(CONFIG, client);
    const res = await req(api, "POST", "/infra/instances", ownerToken, {
      instanceType: "m5.24xlarge",
      autoStopHours: 4,
    });
    expect(res.status).toBe(422);
    expect((await j(res)).error.code).toBe("instance_type_not_allowed");
    expect(calls.run).toHaveLength(0); // never asked AWS to launch anything
  });

  it("refuses a start that would push month-to-date + projected over the cap", async () => {
    const { client, calls } = recordingClient();
    // Tiny cap: even the cheapest instance's projected cost exceeds it.
    const api = makeApi({ ...CONFIG, capUsd: 0.01 }, client);
    const res = await req(api, "POST", "/infra/instances", ownerToken, {
      instanceType: "t3.micro",
      autoStopHours: 4,
    });
    expect(res.status).toBe(409);
    expect((await j(res)).error.code).toBe("spend_cap_exceeded");
    expect(calls.run).toHaveLength(0);
  });
});

describe("owner-only lifecycle", () => {
  it("lets the owner start, list, stop and terminate; agent tokens get 403", async () => {
    const { client, calls } = recordingClient();
    const api = makeApi(CONFIG, client);

    // Agent cannot start.
    const agentStart = await req(api, "POST", "/infra/instances", agentToken, {
      instanceType: "t3.small",
      autoStopHours: 4,
    });
    expect(agentStart.status).toBe(403);
    expect(calls.run).toHaveLength(0);

    // Owner starts.
    const start = await req(api, "POST", "/infra/instances", ownerToken, {
      instanceType: "t3.small",
      autoStopHours: 4,
      name: "owner-box",
    });
    expect(start.status).toBe(201);
    const inst = await j(start);
    expect(inst).toMatchObject({ instanceType: "t3.small", state: "running", usdPerHour: 0.0208 });
    expect(calls.run).toEqual([{ instanceType: "t3.small" }]);
    const id = inst.instanceId as string;

    // It appears in the list as running, with an hourly price and an estimate.
    const list = await j(await req(api, "GET", "/infra", ownerToken));
    expect(list.configured).toBe(true);
    expect(list.instances.some((i: { instanceId: string }) => i.instanceId === id)).toBe(true);

    // Agent cannot stop or terminate.
    expect((await req(api, "POST", `/infra/instances/${id}/stop`, agentToken)).status).toBe(403);
    expect((await req(api, "POST", `/infra/instances/${id}/terminate`, agentToken)).status).toBe(403);
    expect(calls.stop).toHaveLength(0);
    expect(calls.terminate).toHaveLength(0);

    // Owner stops it.
    const stop = await req(api, "POST", `/infra/instances/${id}/stop`, ownerToken);
    expect(stop.status).toBe(200);
    expect((await j(stop)).state).toBe("stopped");
    expect(calls.stop).toEqual([id]);

    // Owner terminates it.
    const term = await req(api, "POST", `/infra/instances/${id}/terminate`, ownerToken);
    expect(term.status).toBe(200);
    expect((await j(term)).state).toBe("terminated");
    expect(calls.terminate).toEqual([id]);
  });
});

describe("daily backstop", () => {
  it("stops instances past their auto-stop timer and leaves others running", async () => {
    const { client, calls } = recordingClient();
    const now = new Date();
    const expiredAt = new Date(now.getTime() - 60_000); // 1 min ago
    const futureAt = new Date(now.getTime() + 3_600_000); // in 1 h

    await db.insert(cloudInstances).values([
      {
        instanceId: "i-expired",
        instanceType: "t3.small",
        usdPerHour: 0.0208,
        state: "running",
        autoStopAt: expiredAt,
        launchedBy: "user:e2e-owner",
        launchedAt: new Date(now.getTime() - 5 * 3_600_000),
        sandbox: true,
      },
      {
        instanceId: "i-future",
        instanceType: "t3.small",
        usdPerHour: 0.0208,
        state: "running",
        autoStopAt: futureAt,
        launchedBy: "user:e2e-owner",
        launchedAt: now,
        sandbox: true,
      },
    ]);

    const stopped = await stopExpiredInstances(db, client, now);
    expect(stopped).toEqual(["i-expired"]);
    expect(calls.stop).toEqual(["i-expired"]);

    // The endpoint is reachable with the alerts/admin scope and returns the same.
    const viaApi = makeApi(CONFIG, client);
    const backstop = await req(viaApi, "POST", "/infra/backstop", ownerToken);
    expect(backstop.status).toBe(200);
    expect((await j(backstop)).stopped).toEqual([]); // nothing new is expired now
  });
});
