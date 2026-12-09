import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InboundMessage, OpenBotAutomationClient, Router, Store } from "../src";
import { mockOpenBot } from "./mock-openbot";

let dir: string, client: OpenBotAutomationClient, host: Awaited<ReturnType<typeof mockOpenBot>>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "automation-"));
  host = await mockOpenBot(dir);
  client = new OpenBotAutomationClient(dir);
});
afterEach(async () => {
  await host.server.stop(true);
  await rm(dir, { recursive: true, force: true });
});
test("Local Scripts contract from discovery through completion and pending interactions", async () => {
  expect((await client.agents())[0]?.id).toBe("ada");
  const key = await client.enqueue("ada", "hello", "stable");
  expect(await client.enqueue("ada", "hello", "stable")).toBe(key);
  expect((await client.wait("ada", key, { intervalMs: 0 })).answer).toBe("done");
  const pending = await client.pending("ada");
  expect(pending.browserTakeovers[0]?.requiresOpenBot).toBe(true);
  expect((await client.answer("ada", "ask", { build: ["Debug"] })).ok).toBe(true);
  expect((await client.respond("ada", "confirm", "decline")).ok).toBe(true);
  expect((await client.clear("ada")).ok).toBe(true);
});
test("same client follows token and port rotation", async () => {
  await client.agents();
  const previous = host;
  host = await mockOpenBot(dir);
  await previous.server.stop(true);
  await client.agents();
  expect(host.calls).toHaveLength(1);
});
test("discovery cannot redirect credentials off loopback and HTTP failures carry only status", async () => {
  await writeFile(join(dir, "token"), "wrong");
  await expect(client.agents()).rejects.toMatchObject({ code: "automation", status: 401 });
  await writeFile(join(dir, "url"), "https://example.invalid");
  await expect(client.agents()).rejects.toMatchObject({ code: "configuration" });
  expect(host.calls).toBeEmpty();
});

test("router enqueues one OpenBot turn for concurrent copies of an allowed event", async () => {
  const store = new Store(":memory:");
  try {
    const event: InboundMessage = {
      provider: "zalo-oa",
      connectionId: "oa",
      platformMessageId: "msg",
      chat: { kind: "dm", id: "alice" },
      authorId: "alice",
      text: "hello",
      selfAuthored: false,
    };
    store.allow(event, event.chat);
    store.setRoute(event, { mode: "direct", agentId: "ada" });
    const router = new Router(store, client);
    const [first, second] = await Promise.all([router.forward(event), router.forward(event)]);
    expect(first.status).toBe("enqueued");
    expect(second.status).toBe("duplicate");
    expect(host.calls).toHaveLength(1);
    if (first.status === "enqueued")
      expect((await client.wait(first.agentId, first.deliveryId, { intervalMs: 0 })).answer).toBe(
        "done",
      );
    expect(store.history(event, event.chat)).toEqual([{ authorId: "alice", text: "hello" }]);
  } finally {
    store.close();
  }
});

test("a single-agent enqueue requires one unambiguous delivery", async () => {
  const receipt = { id: "one", recipientAgentId: "ada" };
  const broken = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({ messageId: "m", deliveries: [receipt, { ...receipt, id: "two" }] }),
  });
  try {
    await writeFile(join(dir, "url"), broken.url.origin);
    await expect(client.enqueue("ada", "hello", "id")).rejects.toMatchObject({ code: "protocol" });
  } finally {
    await broken.stop(true);
  }
});
