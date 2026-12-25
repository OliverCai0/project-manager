import { describe, expect, it } from "vitest";
import { createFakeOllama } from "./fake-ollama";
import { chatStructured, listLoadedModels, unloadModel } from "./ollama-client";

describe("ollama-client", () => {
  it("sends the schema and keep_alive, and returns the assistant content + latency", async () => {
    const fake = createFakeOllama({ chat: () => JSON.stringify({ title: "x" }) });
    const result = await chatStructured(
      { baseUrl: "http://localhost:11434", fetchImpl: fake.fetchImpl },
      "llama3.2:3b",
      [{ role: "user", content: "hi" }],
      { type: "object", properties: { title: { type: "string" } } },
      "2m",
    );
    expect(result.content).toBe(JSON.stringify({ title: "x" }));
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.body).toMatchObject({
      model: "llama3.2:3b",
      format: { type: "object", properties: { title: { type: "string" } } },
      keep_alive: "2m",
      stream: false,
    });
  });

  it("throws on a non-2xx response", async () => {
    const fake = createFakeOllama({ chat: () => "" });
    fake.fetchImpl = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    await expect(
      chatStructured({ baseUrl: "http://localhost:11434", fetchImpl: fake.fetchImpl }, "m", [], {}, "2m"),
    ).rejects.toThrow(/ollama chat failed: 500/);
  });

  it("unloadModel evicts via empty messages + keep_alive 0", async () => {
    const fake = createFakeOllama({ chat: () => "" });
    await unloadModel({ baseUrl: "http://localhost:11434", fetchImpl: fake.fetchImpl }, "llama3.2:3b");
    expect(fake.unloadCalls()).toHaveLength(1);
    expect(fake.unloadCalls()[0]?.body).toMatchObject({ model: "llama3.2:3b", messages: [], keep_alive: 0 });
  });

  it("lists loaded models from /api/ps", async () => {
    const fake = createFakeOllama({
      chat: () => "",
      loaded: [{ name: "llama3.2:3b", sizeBytes: 2_000_000_000 }],
    });
    const loaded = await listLoadedModels({ baseUrl: "http://localhost:11434", fetchImpl: fake.fetchImpl });
    expect(loaded).toEqual([{ name: "llama3.2:3b", sizeBytes: 2_000_000_000, sizeVramBytes: undefined }]);
  });
});
