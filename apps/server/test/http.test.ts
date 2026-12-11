import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Diagnostics, Store, Vault } from "@openbot-zalo/core";
import { createRuntime as bot } from "@openbot-zalo/zalo-bot";
import { createRuntime as oa } from "@openbot-zalo/zalo-oa";
import { createRuntime as personal } from "@openbot-zalo/zalo-personal";
import { mockOpenBot } from "../../../packages/core/test/mock-openbot";
import { type Config, configFrom } from "../src/config";
import { handler } from "../src/http";
import { startServer } from "../src/index";
import { lockDataDir } from "../src/lock";
import { Registry } from "../src/registry";

const key = "o".repeat(32),
  botKey = "b".repeat(32),
  oaKey = "a".repeat(32),
  hookKey = "h".repeat(32);
const credentials = { botId: "own", botToken: "fixture:token", webhookSecret: hookKey };
const account = { provider: "zalo-bot", connectionId: "billing", credentials } as const;
const path = "/admin/connections/zalo-bot/billing";
let dir: string, conf: Config, store: Store, reg: Registry;
let sent: { op: string; body: unknown }[];
function makeReg(diagnostics?: Diagnostics, failSend = false) {
  return new Registry(
    conf,
    store,
    new Vault(store, conf.encryptionKey),
    {
      "zalo-bot": (ctx) =>
        bot(ctx, async (url, init) => {
          const op = url.split("/").at(-1) ?? "";
          sent.push({ op, body: JSON.parse(String(init.body)) });
          if (failSend && op === "sendMessage")
            throw Error("private-canary SDK error with recipient");
          return Response.json({
            ok: true,
            result: op === "getMe" ? { id: "own" } : { message_id: "sent" },
          });
        }),
      "zalo-oa": (ctx) =>
        oa(ctx, async () => {
          throw Error("network not expected");
        }),
      "zalo-personal": personal,
    },
    diagnostics,
  );
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zalo-http-"));
  conf = configFrom({
    API_KEY: key,
    ENCRYPTION_KEY: "00".repeat(32),
    MCP_ZALO_BOT_KEY: botKey,
    MCP_ZALO_OA_KEY: oaKey,
    DATA_DIR: dir,
    OPENBOT_AUTOMATION_DIR: dir,
    PUBLIC_BASE_URL: "https://bridge.invalid",
  });
  store = Store.open(dir);
  reg = makeReg();
  sent = [];
});
afterEach(async () => {
  await reg.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
function call(
  url: string,
  method = "GET",
  auth: string | null = key,
  data?: unknown,
  extra: Record<string, string> = {},
) {
  return handler(reg)(
    new Request(`https://bridge.invalid${url}`, {
      method,
      headers: {
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
        ...(data === undefined ? {} : { "Content-Type": "application/json" }),
        ...extra,
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    }),
  );
}
test("keys are distinct and scoped, browser origins and query auth denied before dispatch", async () => {
  expect(() =>
    configFrom({ API_KEY: key, MCP_ZALO_BOT_KEY: key, ENCRYPTION_KEY: "11".repeat(32) }),
  ).toThrow("distinct");
  for (const [url, wrong] of [
    ["/mcp/zalo-bot", key],
    ["/mcp/zalo-oa", botKey],
    ["/mcp/zalo-personal", key],
    ["/admin/connections", botKey],
  ] as const)
    expect((await call(url, "POST", wrong, account)).status).toBe(401);
  expect((await call(`/admin/connections?key=${key}`, "GET", null)).status).toBe(400);
  expect(
    (
      await call("/admin/connections", "GET", key, undefined, {
        Origin: "https://somewhere.invalid",
      })
    ).status,
  ).toBe(403);
  expect(
    (await call("/admin/connections", "GET", key, undefined, { "X-API-Key": key })).status,
  ).toBe(401);
  expect(
    (await call("/admin/connections", "GET", null, undefined, { "X-API-Key": key })).status,
  ).toBe(200);
  expect((await call("/admin/connections", "POST", key, { ...account, extra: true })).status).toBe(
    400,
  );
  expect(
    (
      await call("/admin/connections", "POST", key, {
        ...account,
        credentials: { ...credentials, botToken: "unused".repeat(23000) },
      })
    ).status,
  ).toBe(413);
  expect(await (await call("/admin/connections")).json()).toEqual([]);
  const init = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
  };
  const res = await call("/mcp/zalo-oa", "POST", oaKey, init, {
    Accept: "application/json, text/event-stream",
  });
  expect(res.status).toBe(200);
  expect((await res.json()).result.serverInfo.name).toBe("zalo-oa");
});
test("registration is atomic, pins account identity, separates connections and never returns credentials", async () => {
  expect((await call("/admin/connections", "POST", key, account)).status).toBe(201);
  expect((await call("/admin/connections", "POST", key, account)).status).toBe(409);
  for (const credentials2 of [
    { ...credentials, botId: "other", botToken: "another" },
    { ...credentials, webhookSecret: "x".repeat(32) },
  ])
    expect(
      (
        await call("/admin/connections", "POST", key, {
          ...account,
          connectionId: "another",
          credentials: credentials2,
        })
      ).status,
    ).toBe(409);
  expect(store.connections()).toHaveLength(1);
  expect(
    (await call(`${path}/credentials`, "PUT", key, { ...credentials, botId: "impostor" })).status,
  ).toBe(409);
  const row = await (await call(path)).json();
  expect(row).toMatchObject({ enabled: false, allowlist: [], routes: [] });
  expect(JSON.stringify(row)).not.toContain("token");
  const sealed = store.db
    .query<{ sealed: Uint8Array }, []>("SELECT sealed FROM secrets WHERE name='botToken'")
    .get();
  expect(Buffer.from(sealed?.sealed ?? []).includes(credentials.botToken)).toBe(false);
  expect((await call(`${path}/enable`, "POST")).status).toBe(204);
  expect((await call(`${path}/credentials`, "PUT", key, credentials)).status).toBe(409);
  expect((await call(`${path}/disable`, "POST")).status).toBe(204);
  expect(reg.runtime(account)).toBeUndefined();
});
test("authenticated webhook -> durable allowlist/route -> restart -> mock OpenBot -> original provider/chat exactly once", async () => {
  const host = await mockOpenBot(dir);
  try {
    await call("/admin/connections", "POST", key, account);
    await call(`${path}/enable`, "POST");
    const chat = { kind: "dm", id: "peer" },
      data = {
        event_name: "message.text.received",
        message: {
          message_id: "m1",
          date: Date.now(),
          from: { id: "peer", is_bot: false },
          chat: { id: "peer", chat_type: "PRIVATE" },
          text: "from Zalo",
        },
      };
    const inbound = (secret: string) =>
      call("/webhooks/zalo-bot/billing", "POST", null, data, { "X-Bot-Api-Secret-Token": secret });
    await call(`${path}/route`, "PUT", key, { mode: "orchestrator", agentId: "other" });
    await call(`${path}/route`, "PUT", key, { chat, mode: "direct", agentId: "ada" });
    expect((await inbound(hookKey)).status).toBe(200);
    await reg.bridge.tick();
    expect(host.calls).toHaveLength(0);
    await call(`${path}/allowlist`, "PUT", key, { chat });
    expect((await inbound("wrong")).status).toBe(403);
    expect((await inbound(hookKey)).status).toBe(200);
    await inbound(hookKey);
    expect(host.calls).toHaveLength(0);
    await reg.stop();
    store.close();
    store = Store.open(dir);
    reg = makeReg();
    await reg.restore();
    for (let i = 0; i < 4; i++) await reg.bridge.tick();
    expect(host.calls.filter((c) => c.path === "/v1/agents/ada/messages")).toHaveLength(1);
    expect(sent).toEqual([
      { op: "getMe", body: {} },
      { op: "sendMessage", body: { chat_id: "peer", text: "done" } },
    ]);
    expect((await (await call(`${path}/deliveries`)).json())[0].outcome).toBe("sent");
    expect((await call(`${path}/route`, "DELETE", key, { chat })).status).toBe(204);
    expect(
      store.route({ provider: "zalo-bot", connectionId: "billing" }, { kind: "dm", id: "peer" })
        ?.agentId,
    ).toBe("other");
  } finally {
    await host.server.stop(true);
  }
});
test("OAuth start and personal pairing are admin only; public callbacks require valid state", async () => {
  await call("/admin/connections", "POST", key, {
    provider: "zalo-oa",
    connectionId: "oa",
    credentials: { appId: "12", oaId: "34", oaSecretKey: "oa-secret", appSecret: "app-secret" },
  });
  await call("/admin/connections/zalo-oa/oa/enable", "POST");
  const start = "/oauth/zalo-oa/oa/start";
  expect((await call(start, "GET", oaKey)).status).toBe(401);
  const res = await call(start);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(new URL((await res.json()).url).origin).toBe("https://oauth.zaloapp.com");
  expect(
    (await call("/oauth/zalo-oa/oa/callback?code=x&state=wrong&oa_id=34", "GET", null)).status,
  ).toBe(403);
  expect(
    (await call("/admin/connections/zalo-personal/personal/pair", "POST", botKey)).status,
  ).toBe(401);
});
test("real health listener acquires one supervisor lock and releases it on shutdown", async () => {
  const dbdir = join(dir, "locked");
  const unlock = lockDataDir(dbdir);
  expect(() => lockDataDir(dbdir)).toThrow("lock");
  unlock();
  const srv = await startServer({ ...conf, port: 0, dataDir: dbdir });
  try {
    expect(await (await fetch(`http://127.0.0.1:${srv.port}/health`)).json()).toEqual({ ok: true });
    await expect(startServer({ ...conf, port: 0, dataDir: dbdir })).rejects.toThrow("lock");
  } finally {
    await srv.stop();
  }
  lockDataDir(dbdir)();
});

test("HTTP and logical MCP failures are visible without recording input, even on HTTP 200", async () => {
  const lines: string[] = [];
  await reg.stop();
  reg = makeReg(new Diagnostics("debug", (s) => lines.push(s)));
  const privateValue = "private-canary";
  const args = {
    jsonrpc: "2.0",
    id: privateValue,
    method: "tools/call",
    params: {
      name: "send_text",
      arguments: {
        connectionId: privateValue,
        chat: { kind: "dm", id: privateValue },
        text: privateValue,
      },
    },
  };
  expect(
    (
      await call("/mcp/zalo-bot", "POST", botKey, args, {
        Accept: "application/json, text/event-stream",
        "X-Request-ID": privateValue,
      })
    ).status,
  ).toBe(200);
  // SDK rejects unknown tools before executing any app callback.
  const invalid = { ...args, params: { name: privateValue, arguments: {} } };
  expect(
    (
      await call("/mcp/zalo-bot", "POST", botKey, invalid, {
        Accept: "application/json, text/event-stream",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await call("/admin/connections/zalo-bot/private-canary/credentials", "PUT", privateValue, {
        password: privateValue,
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await call(
        "/oauth/zalo-oa/private-canary/callback?code=private-canary&state=private-canary",
        "GET",
        null,
      )
    ).status,
  ).toBe(404);
  expect((await call("/health", "GET", null)).status).toBe(200);
  const rows = lines.map((s) => JSON.parse(s));
  const tool = rows.find((r) => r.event === "mcp.send_text");
  expect(tool).toMatchObject({ level: "warn", outcome: "rejected", provider: "zalo-bot" });
  expect(rows.find((r) => r.event === "http.mcp" && r.request === tool.request)).toMatchObject({
    status: 200,
    method: "POST",
  });
  expect(new Set(rows.filter((r) => r.event === "mcp.rpc").map((r) => r.request)).size).toBe(2);
  expect(rows.find((r) => r.event === "admin.credentials")).toMatchObject({
    provider: "zalo-bot",
    status: 401,
  });
  expect(rows.find((r) => r.event === "http.oauth-callback")).toMatchObject({
    provider: "zalo-oa",
    status: 404,
  });
  expect(rows.some((r) => r.event === "http.health")).toBe(false);
  for (const sensitive of [privateValue, hookKey, botKey, oaKey, key])
    expect(lines.join("")).not.toContain(sensitive);
});

test("a webhook, worker ticks, Local Scripts and an unconfirmed provider send share a private job alias", async () => {
  const lines: string[] = [];
  await reg.stop();
  reg = makeReg(new Diagnostics("debug", (s) => lines.push(s)), true);
  const host = await mockOpenBot(dir);
  try {
    await call("/admin/connections", "POST", key, account);
    await call(`${path}/enable`, "POST");
    const chat = { kind: "dm", id: "private-canary-peer" };
    await call(`${path}/allowlist`, "PUT", key, { chat });
    await call(`${path}/route`, "PUT", key, { chat, mode: "direct", agentId: "ada" });
    const event = {
      event_name: "message.text.received",
      message: {
        message_id: "private-canary-id",
        date: Date.now(),
        from: { id: chat.id, is_bot: false },
        chat: { id: chat.id, chat_type: "PRIVATE" },
        text: "private-canary text",
      },
    };
    expect(
      (
        await call("/webhooks/zalo-bot/billing", "POST", null, event, {
          "X-Bot-Api-Secret-Token": hookKey,
        })
      ).status,
    ).toBe(200);
    for (let i = 0; i < 5; i++) await reg.bridge.tick();
    const rows = lines.map((s) => JSON.parse(s));
    const intake = rows.find((r) => r.event === "bridge.intake" && r.outcome === "queued");
    expect(intake.job).toMatch(/^[a-f0-9]{20}$/);
    expect(rows.find((r) => r.event === "http.webhook").request).toBe(intake.request);
    const job = rows.filter((r) => r.job === intake.job);
    for (const event of ["automation.enqueue", "automation.delivery", "provider.send"]) {
      expect(job.find((r) => r.event === event)?.provider).toBe("zalo-bot");
      expect(job.find((r) => r.event === event)?.request).toBeUndefined();
    }
    expect(job.find((r) => r.event === "provider.send")).toMatchObject({
      level: "error",
      outcome: "unconfirmed",
      reason: "unavailable",
    });
    expect(sent.filter((c) => c.op === "sendMessage")).toHaveLength(1);
    const delivery = (await (await call(`${path}/deliveries`)).json())[0];
    expect(delivery.outcome).toBe("outbound-claimed");
    for (const sensitive of [
      "private-canary",
      "billing",
      delivery.key,
      credentials.botToken,
      hookKey,
      dir,
    ])
      expect(lines.join("")).not.toContain(sensitive);
  } finally {
    await host.server.stop(true);
  }
});

test("startup identifies the failing boundary without logging paths or vault keys", async () => {
  const lines: string[] = [];
  await expect(
    startServer(
      {
        ...conf,
        dataDir: join(dir, "private-canary-directory"),
        encryptionKey: "private-canary-key",
      },
      new Diagnostics("info", (s) => lines.push(s)),
    ),
  ).rejects.toThrow();
  expect(lines.map((s) => JSON.parse(s))).toEqual([
    expect.objectContaining({
      source: "openbot-zalo",
      level: "error",
      event: "storage.vault",
      reason: "configuration",
    }),
  ]);
  expect(lines.join("")).not.toContain("private-canary");
});

test("Bot and OA webhook rejections log what failed but never include the signature, event, or URL", async () => {
  const lines: string[] = [];
  await reg.stop();
  reg = makeReg(new Diagnostics("info", (s) => lines.push(s)));
  await call("/admin/connections", "POST", key, account);
  await call(`${path}/enable`, "POST");
  await call("/admin/connections", "POST", key, {
    provider: "zalo-oa",
    connectionId: "private-canary-oa",
    credentials: {
      appId: "12",
      oaId: "34",
      appSecret: "private-canary-app",
      oaSecretKey: "private-canary-oa-secret",
    },
  });
  await call("/admin/connections/zalo-oa/private-canary-oa/enable", "POST");
  for (const [p, id, header] of [
    ["zalo-bot", "billing", "X-Bot-Api-Secret-Token"],
    ["zalo-oa", "private-canary-oa", "X-ZEvent-Signature"],
  ] as const) {
    expect(
      (
        await call(
          `/webhooks/${p}/${id}`,
          "POST",
          null,
          { text: "private-canary-body" },
          { [header]: "private-canary-signature" },
        )
      ).status,
    ).toBe(403);
  }
  const rows = lines.map((l) => JSON.parse(l));
  for (const event of ["bot.webhook", "oa.webhook"])
    expect(rows).toContainEqual(
      expect.objectContaining({ event, level: "warn", reason: "authentication", status: 403 }),
    );
  expect(lines.join("")).not.toContain("private-canary");
});

test("/mcp/admin requires API_KEY and manages wildcard and per-chat allowlist", async () => {
  await call("/admin/connections", "POST", key, account);
  const rpc = (method: string, params: Record<string, unknown> = {}) => ({
    jsonrpc: "2.0",
    id: 1,
    method,
    params,
  });
  const accept = { Accept: "application/json, text/event-stream" };
  expect((await call("/mcp/admin", "POST", botKey, rpc("tools/list"), accept)).status).toBe(401);
  const allowRes = await call(
    "/mcp/admin",
    "POST",
    key,
    rpc("tools/call", {
      name: "admin_allow_chat",
      arguments: {
        provider: "zalo-bot",
        connectionId: "billing",
        chat: { kind: "dm", id: "*" },
      },
    }),
    accept,
  );
  expect(allowRes.status).toBe(200);
  const allowBody = await allowRes.json();
  expect(allowBody.result.isError).not.toBe(true);
  expect(
    store.isAllowed({ provider: "zalo-bot", connectionId: "billing" }, { kind: "dm", id: "999" }),
  ).toBe(true);
  const revokeRes = await call(
    "/mcp/admin",
    "POST",
    key,
    rpc("tools/call", {
      name: "admin_revoke_chat",
      arguments: {
        provider: "zalo-bot",
        connectionId: "billing",
        chat: { kind: "dm", id: "*" },
      },
    }),
    accept,
  );
  expect(revokeRes.status).toBe(200);
  expect(
    store.isAllowed({ provider: "zalo-bot", connectionId: "billing" }, { kind: "dm", id: "999" }),
  ).toBe(false);
});
