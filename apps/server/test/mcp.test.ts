import { afterEach, beforeEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  type Chat,
  type Connection,
  type OutboundBody,
  type Provider,
  type ProviderRuntime,
  Store,
} from "@openbot-zalo/core";
import { version } from "../../../package.json";
import { handleMcp, type McpServices } from "../src/mcp";

const bot = { provider: "zalo-bot", connectionId: "shared" } as const;
const oa = { provider: "zalo-oa", connectionId: "shared" } as const;
const dm: Chat = { kind: "dm", id: "13" };
const group: Chat = { kind: "group", id: "29" };
const target = { connectionId: "shared", chat: dm };
const clients: Client[] = [];
let store: Store;
let services: McpServices;
let sent: { c: Connection; chat: Chat; body: OutboundBody }[];
beforeEach(() => {
  store = new Store(":memory:");
  sent = [];
  services = {
    store,
    connections: (p) => (p === "zalo-bot" ? ["shared", "bot-only"] : ["shared"]),
    runtime: (c) => ({
      async start() {},
      async stop() {},
      async send(chat, body) {
        sent.push({ c, chat, body });
      },
      status: () => ({ state: "ready", detail: "secret runtime diagnostic" }),
    }),
  };
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  store.close();
});

// Exercise wire negotiation and the client's HTTP transport without a listener or external fetch.
async function open(provider: Provider) {
  const url = new URL(`https://bridge.invalid/mcp/${provider}`);
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: (input, init) => {
      const req = new Request(input, init);
      expect(new URL(req.url).pathname).toBe(url.pathname);
      return handleMcp(req, provider, services);
    },
  });
  const client = new Client({ name: "offline-test", version: "1" });
  clients.push(client);
  await client.connect(transport);
  expect(client.getServerVersion()).toMatchObject({ name: provider, version });
  expect(transport.sessionId).toBeUndefined();
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  const item = result.content[0];
  if (item?.type !== "text") throw new Error("Expected a text tool result");
  return { error: result.isError ?? false, text: item.text };
}

function record(c: Connection, chat: Chat, text: string) {
  store.record(
    { ...c, chat, text, authorId: "person", platformMessageId: chat.id, selfAuthored: false },
    "delivery",
  );
}

test("SDK handshake, discovery and call: only provider tools, with explicit schemas", async () => {
  const client = await open("zalo-personal");
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual([
    "connection_status",
    "list_chats",
    "list_connections",
    "list_groups",
    "read_history",
    "send_file",
    "send_image",
    "send_text",
  ]);
  expect(tools.find((t) => t.name === "send_text")?.inputSchema).toMatchObject({
    type: "object",
    required: ["connectionId", "chat", "text"],
    additionalProperties: false,
    properties: {
      connectionId: { type: "string" },
      chat: { type: "object", required: ["kind", "id"] },
      text: { type: "string" },
    },
  });
  expect(JSON.parse((await call(client, "list_connections", {})).text)).toEqual(["shared"]);
  expect(await call(client, "connection_status", { connectionId: "shared" })).toEqual({
    error: false,
    text: '{"state":"ready"}',
  });
  expect(
    (await call(client, "send_image", { ...target, url: "https://t.f3.photo.zdn.vn/a" })).error,
  ).toBe(true);
});

test("allowlists and history are local to URL provider, connection and chat kind", async () => {
  store.allow(bot, dm);
  store.allow(oa, group);
  store.allow({ ...oa, connectionId: "other" }, dm);
  record(bot, dm, "bot history");
  record(oa, dm, "revoked OA history");
  record(oa, group, "group history");
  const [b, o] = await Promise.all([open(bot.provider), open(oa.provider)]);
  expect(JSON.parse((await call(b, "list_chats", { connectionId: "shared" })).text)).toEqual([dm]);
  expect(JSON.parse((await call(o, "list_groups", { connectionId: "shared" })).text)).toEqual([
    group,
  ]);
  expect(JSON.parse((await call(b, "list_groups", { connectionId: "shared" })).text)).toEqual([]);
  expect((await call(b, "read_history", target)).text).toBe(
    '[{"authorId":"person","text":"bot history"}]',
  );
  for (const args of [
    target,
    { ...target, provider: bot.provider },
    { ...target, connectionId: "bot-only" },
    { ...target, chat: { kind: "dm", id: group.id } },
  ]) {
    const response = await call(o, "read_history", args);
    expect(response.error).toBe(true);
    expect(response.text).not.toContain("revoked OA history");
    expect(response.text).not.toContain("bot history");
    expect((await call(o, "send_text", { ...args, text: "hi" })).error).toBe(true);
  }
  expect((await call(o, "send_text", { ...target, chat: group, text: "hi" })).error).toBe(false);
  expect(sent).toEqual([{ c: oa, chat: group, body: { text: "hi" } }]);
  store.revoke(bot, dm);
  expect((await call(b, "read_history", target)).text).toContain("not allowlisted");
  expect((await call(b, "send_text", { ...target, text: "no" })).error).toBe(true);
  expect(sent).toHaveLength(1);
});

test("media tools enforce permissions and HTTPS CDN restrictions before sending", async () => {
  const client = await open("zalo-bot");
  const url = "https://t.f3.photo.zdn.vn/path/photo.png";
  for (const name of ["send_image", "send_file"]) {
    expect((await call(client, name, { ...target, url })).error).toBe(true);
  }
  store.allow(bot, dm);
  for (const bad of [
    "http://t.f3.photo.zdn.vn/a",
    "https://localhost/a",
    "https://zdn.vn.evil.invalid/a",
    "https://t.f3.photo.zdn.vn:8443/a",
    "https://user@t.f3.photo.zdn.vn/a",
    "file:///tmp/path",
    "https://127.0.0.1/a",
    "https://unrelated.invalid/a",
    "https://unreviewed.zdn.vn/a",
  ]) {
    expect((await call(client, "send_image", { ...target, url: bad })).error).toBe(true);
  }
  expect(sent).toHaveLength(0);
  expect((await call(client, "send_image", { ...target, url, caption: "photo" })).error).toBe(
    false,
  );
  expect(sent).toEqual([
    { c: bot, chat: dm, body: { text: "photo", media: { kind: "image", url } } },
  ]);
});

test("two accounts sharing an ID never borrow each other's media send permission", async () => {
  store.allow(oa, dm);
  const [b, o] = await Promise.all([open(bot.provider), open(oa.provider)]);
  const url = "https://f10-zpcloud.zdn.vn/document.pdf";
  expect((await call(b, "send_file", { ...target, url })).error).toBe(true);
  expect((await call(o, "send_file", { ...target, url })).error).toBe(true);
  expect((await call(o, "send_file", { ...target, fileToken: "uploaded-doc" })).error).toBe(false);
  expect(sent).toEqual([
    { c: oa, chat: dm, body: { text: "", media: { kind: "oa-file", token: "uploaded-doc" } } },
  ]);
  store.revoke(oa, dm);
  expect((await call(o, "send_file", { ...target, url })).error).toBe(true);
  expect(sent).toHaveLength(1);
});

test("runtime absence and failures have sanitized, actionable results", async () => {
  const client = await open("zalo-bot");
  store.allow(bot, dm);
  services.runtime = () => undefined;
  expect((await call(client, "send_text", { ...target, text: "test" })).text).toContain(
    "Connection unavailable",
  );
  const fault = "https://credentials.invalid/?token=sensitive";
  const runtime: ProviderRuntime = {
    async start() {},
    async stop() {},
    status: () => ({ state: fault, detail: fault }),
    async send() {
      throw new Error(fault);
    },
  };
  services.runtime = () => runtime;
  expect((await call(client, "connection_status", { connectionId: "shared" })).text).toBe(
    '{"state":"unknown"}',
  );
  const failure = await call(client, "send_text", { ...target, text: "test" });
  expect(failure.error).toBe(true);
  expect(failure.text).toContain("Send not confirmed");
  expect(failure.text).not.toContain(fault);
});

test("stateless endpoint rejects unsupported methods, browser origins and malformed JSON", async () => {
  const url = "https://bridge.invalid/mcp/zalo-bot";
  for (const method of ["GET", "DELETE", "PUT"]) {
    const res = await handleMcp(new Request(url, { method }), bot.provider, services);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  }
  expect(
    (
      await handleMcp(
        new Request(url, { method: "POST", headers: { Origin: "https://browser.invalid" } }),
        bot.provider,
        services,
      )
    ).status,
  ).toBe(403);
  const invalid = new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: "not-json secret",
  });
  const res = await handleMcp(invalid, bot.provider, services);
  expect(res.status).toBe(400);
  expect(await res.text()).not.toContain("secret");
});

test("wildcard DM allowlist permits real DMs while rejecting literal '*' as a send target", async () => {
  store.allow(bot, { kind: "dm", id: "*" });
  const client = await open("zalo-bot");
  expect((await call(client, "send_text", { ...target, text: "hello" })).error).toBe(false);
  expect(sent).toEqual([{ c: bot, chat: dm, body: { text: "hello" } }]);
  expect(
    (
      await call(client, "send_text", {
        connectionId: "shared",
        chat: { kind: "dm", id: "*" },
        text: "x",
      })
    ).error,
  ).toBe(true);
  expect(
    (await call(client, "send_text", { connectionId: "shared", chat: group, text: "x" })).error,
  ).toBe(true);
  store.revoke(bot, { kind: "dm", id: "*" });
  expect((await call(client, "send_text", { ...target, text: "after revoke" })).error).toBe(true);
});
