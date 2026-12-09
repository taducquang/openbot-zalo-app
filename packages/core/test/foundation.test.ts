import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientMessageId, HISTORY_LIMIT, type InboundMessage, Router, Store, Vault } from "../src";

let store: Store;
const m: InboundMessage = {
  provider: "zalo-personal",
  connectionId: "1",
  platformMessageId: "p",
  chat: { kind: "dm", id: "u" },
  authorId: "u",
  text: "hi",
  selfAuthored: false,
};
const group: InboundMessage = { ...m, chat: { kind: "group", id: "g" } };
beforeEach(() => {
  store = new Store(":memory:");
});
afterEach(() => store.close());
test("vault authenticates the secret and its row identity", () => {
  const key = randomBytes(32).toString("hex");
  expect(() => new Vault(store, "short")).toThrow();
  const vault = new Vault(store, key);
  expect(vault.get(m, "token")).toBeNull();
  vault.put(m, "token", "sample credential");
  expect(vault.get(m, "token")).toBe("sample credential");
  const ciphertext = () =>
    store.db.query<{ sealed: Uint8Array }, []>("SELECT sealed FROM secrets").get()?.sealed;
  const first = ciphertext();
  expect(first).toBeDefined();
  expect(Buffer.from(first ?? []).includes("sample credential")).toBe(false);
  vault.put(m, "token", "sample credential");
  expect(ciphertext()).not.toEqual(first);
  store.db.exec("UPDATE secrets SET name='other'");
  expect(() => vault.get(m, "other")).toThrow("authentication");
});
test("allowlist denies by default and isolates provider, connection, chat kind, sender and self echoes", async () => {
  const enqueue = mock(async () => "delivery");
  const router = new Router(store, { enqueue });
  store.setRoute(m, { mode: "orchestrator", agentId: "a" });
  expect((await router.forward(m)).status).toBe("denied");
  store.allow(m, m.chat);
  for (const change of [
    { selfAuthored: true },
    { authorId: "stranger" },
    { connectionId: "2" },
    { provider: "zalo-bot" as const },
    { chat: { kind: "group" as const, id: "u" }, mentioned: true },
  ])
    expect((await router.forward({ ...m, ...change })).status).toBe("denied");
  store.revoke(m, m.chat);
  expect((await router.forward(m)).status).toBe("denied");
  expect(enqueue).not.toHaveBeenCalled();
});
test("group triggers, orchestrator default, direct chat override and idempotency", async () => {
  const enqueue = mock(async (_agent: string, _text: string, _key: string) => "delivery");
  const router = new Router(store, { enqueue });
  store.allow(m, group.chat);
  expect((await router.forward(group)).status).toBe("denied");
  expect((await router.forward({ ...group, mentioned: true })).status).toBe("unbound");
  store.setRoute(m, { mode: "orchestrator", agentId: "orch" });
  expect((await router.forward({ ...group, mentioned: true })).status).toBe("enqueued");
  expect(enqueue.mock.calls[0]?.[0]).toBe("orch");
  expect(enqueue.mock.calls[0]?.[1]).toContain("--- external zalo message ---");
  expect((await router.forward({ ...group, replyToBot: true })).status).toBe("duplicate");
  await router.forward({ ...group, replyToBot: true, platformMessageId: "next" });
  expect(enqueue.mock.calls[1]?.[1]).toContain('"history":[{"authorId":"u","text":"hi"}]');
  store.allow(m, group.chat, true);
  store.setRoute(m, { mode: "direct", agentId: "bound" }, group.chat);
  const event = { ...group, platformMessageId: "another" };
  await router.forward(event);
  expect(enqueue.mock.calls[2]?.[0]).toBe("bound");
  expect(enqueue.mock.calls[2]?.[1]).not.toContain('"history"');
  expect(enqueue.mock.calls[2]?.[2]).toBe(clientMessageId(event));
});
test("failed dispatch is retryable; over-limit messages are not accepted", async () => {
  const enqueue = mock(async () => "ok");
  enqueue.mockRejectedValueOnce(new Error("unavailable"));
  const router = new Router(store, { enqueue });
  store.allow(m, m.chat);
  store.setRoute(m, { mode: "direct", agentId: "ada" });
  await expect(router.forward(m)).rejects.toThrow("unavailable");
  expect(store.seen(m)).toBe(false);
  expect((await router.forward({ ...m, text: "€".repeat(12000) })).status).toBe("oversize");
  expect((await router.forward(m)).status).toBe("enqueued");
});
test("bounded history and receipts survive reopening a migrated database", () => {
  const dir = mkdtempSync(join(tmpdir(), "store-"));
  try {
    const disk = Store.open(dir);
    try {
      for (let i = 0; i <= HISTORY_LIMIT; i++)
        disk.record({ ...m, platformMessageId: String(i), text: String(i) }, "d");
    } finally {
      disk.close();
    }
    const reopened = Store.open(dir);
    try {
      expect(reopened.history(m, m.chat)).toHaveLength(HISTORY_LIMIT);
      expect(reopened.history(m, m.chat)[0]?.text).toBe("1");
      expect(reopened.seen({ ...m, platformMessageId: "0" })).toBe(true);
      expect(reopened.history({ ...m, connectionId: "2" }, m.chat)).toBeEmpty();
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an existing vault refuses the wrong key before any provider can write credentials", () => {
  const key = randomBytes(32).toString("hex");
  new Vault(store, key).put(m, "proof", "readable");
  expect(() => new Vault(store, randomBytes(32).toString("hex"))).toThrow("authentication");
  expect(new Vault(store, key).get(m, "proof")).toBe("readable");
});
