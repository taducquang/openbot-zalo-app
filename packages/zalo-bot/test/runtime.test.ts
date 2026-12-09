import { expect, mock, test } from "bun:test";
import {
  Diagnostics,
  type DriverContext,
  type Http,
  type InboundMessage,
} from "@openbot-zalo/core";
import { createRuntime } from "../src";

const key = "k".repeat(32);
function fixture(webhook = true) {
  const seen: InboundMessage[] = [];
  const secrets: Record<string, string> = {
    botId: "bot",
    botToken: "test:token",
    ...(webhook ? { webhookSecret: key } : {}),
  };
  const ctx: DriverContext = {
    provider: "zalo-bot",
    connectionId: "c",
    publicBaseUrl: "",
    secret: (k) => secrets[k] ?? null,
    save() {},
    allowed: (c) => c.id === "u",
    receive: async (e) => {
      seen.push(e);
    },
  };
  return { ctx, seen };
}
const message = () => ({
  event_name: "message.text.received",
  message: {
    date: Date.now(),
    message_id: "m",
    chat: { id: "u", chat_type: "PRIVATE" },
    from: { id: "u", is_bot: false },
    text: "hello",
  },
});
const req = (body: unknown, secret = key) =>
  new Request("https://bridge.invalid/hook", {
    method: "POST",
    headers: { "X-Bot-Api-Secret-Token": secret, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
test("webhook verifies secret and timestamp; rejects echoes and mismatched peers", async () => {
  const { ctx, seen } = fixture();
  const rt = createRuntime(ctx, async () => {
    throw Error("network forbidden");
  });
  await rt.start();
  const post = (body: unknown, secret = key) => rt.webhook(req(body, secret));
  expect((await post({}, "wrong")).status).toBe(403);
  const stale = message();
  stale.message.date -= 310000;
  expect((await post(stale)).status).toBe(403);
  expect((await post(message())).status).toBe(200);
  for (const change of [
    { from: { id: "u", is_bot: true } },
    { from: { id: "other", is_bot: false } },
    { chat: { id: "unknown", chat_type: "GROUP" } },
  ])
    await post({ ...message(), message: { ...message().message, ...change } });
  expect(seen.map((e) => e.text)).toEqual(["hello"]);
  ctx.receive = async () => {
    throw Error("SQLite busy");
  };
  expect((await post(message())).status).toBe(503);
  await rt.stop();
});
test("getUpdates uses one event, no offset; stop aborts the outstanding poll", async () => {
  const { ctx, seen } = fixture(false);
  let n = 0;
  const waiting = Promise.withResolvers<void>();
  const http: Http = async (url, init) => {
    if (url.endsWith("getMe")) return Response.json({ ok: true, result: { id: "bot" } });
    expect(JSON.parse(String(init.body))).toEqual({ timeout: "30" });
    if (++n === 1) return Response.json({ ok: true, result: message() });
    waiting.resolve();
    await new Promise<void>((resolve) =>
      init.signal?.addEventListener("abort", () => resolve(), { once: true }),
    );
    throw Error("aborted");
  };
  const rt = createRuntime(ctx, http);
  await rt.start();
  await waiting.promise;
  await rt.stop();
  expect(seen).toHaveLength(1);
  expect(rt.status().state).toBe("stopped");
});
test("send checks bot identity, uses documented media fields, chunks Unicode and checks revocation between sends", async () => {
  const { ctx } = fixture();
  const calls: [string, Record<string, string>][] = [];
  const http: Http = async (url, init) => {
    expect(init.redirect).toBe("error");
    const op = url.split("/").pop() ?? "";
    calls.push([op, JSON.parse(String(init.body))]);
    return Response.json({
      ok: true,
      result: op === "getMe" ? { id: "bot" } : { message_id: "accepted" },
    });
  };
  const rt = createRuntime(ctx, http);
  await rt.start();
  const chat = { kind: "dm", id: "u" } as const;
  await rt.send(chat, {
    text: `${"a".repeat(1999)}🙂`,
    media: { kind: "file", url: "https://t.f3.photo.zdn.vn/doc.pdf" },
  });
  expect(calls[1]).toEqual([
    "sendFile",
    { chat_id: "u", file_url: "https://t.f3.photo.zdn.vn/doc.pdf", caption: "a".repeat(1999) },
  ]);
  expect(calls[2]).toEqual(["sendMessage", { chat_id: "u", text: "🙂" }]);
  const check = mock(() => true)
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(true)
    .mockReturnValue(false);
  await expect(rt.send(chat, { text: "x".repeat(2100) }, check)).rejects.toThrow("not-allowed");
  expect(calls.filter((x) => x[0] === "sendMessage")).toHaveLength(2);
  await rt.stop();
});

test("background diagnostics distinguish a polling failure from a normal no-update timeout", async () => {
  const { ctx } = fixture(false);
  const lines: string[] = [];
  ctx.diagnostics = new Diagnostics("debug", (line) => lines.push(line));
  let polls = 0;
  const rt = createRuntime(ctx, async (url) => {
    if (url.endsWith("getMe")) return Response.json({ ok: true, result: { id: "bot" } });
    if (++polls === 1) return Response.json({ ok: false, error_code: 408 });
    throw Error("private-canary provider URL and token");
  });
  try {
    await rt.start();
    for (let i = 0; i < 100 && rt.status().state !== "reconnecting"; i++) await Bun.sleep(3);
    const retries = lines.map((s) => JSON.parse(s)).filter((r) => r.outcome === "retrying");
    expect(retries).toEqual([
      expect.objectContaining({ event: "bot.poll", provider: "zalo-bot", reason: "unavailable" }),
    ]);
    expect(polls).toBe(2);
    expect(lines.join("")).not.toContain("private-canary");
    expect(lines.join("")).not.toContain("test:token");
  } finally {
    await rt.stop();
  }
});
