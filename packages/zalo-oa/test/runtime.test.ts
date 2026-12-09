import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  Diagnostics,
  type DriverContext,
  type Http,
  type InboundMessage,
} from "@openbot-zalo/core";
import { createRuntime } from "../src";

const config = { appId: "123", oaId: "456", appSecret: "test-app", oaSecretKey: "test-oa" };
const chat = { kind: "dm", id: "777" } as const;
function fixture(http: Http) {
  const data = new Map(Object.entries(config));
  const seen: InboundMessage[] = [];
  const ctx: DriverContext = {
    provider: "zalo-oa",
    connectionId: "billing",
    publicBaseUrl: "https://bridge.invalid",
    allowed: (c) => c.id === chat.id,
    secret: (k) => data.get(k) ?? null,
    save: (k, v) => {
      data.set(k, v);
    },
    receive: async (e) => {
      seen.push(e);
    },
  };
  const rt = createRuntime(ctx, http);
  return { rt, data, seen, ctx };
}
const tokens = () =>
  Response.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: "90000" });
const success = () => Response.json({ error: 0, data: { message_id: "m" } });
const expired = JSON.stringify({
  access: "old-access",
  refresh: "only-once",
  expires: Date.now() - 100,
});
test("parallel OA sends and restart never replay a spent refresh token", async () => {
  let rotates = 0,
    sends = 0;
  const f = fixture(async (url, init) => {
    if (url.endsWith("access_token")) {
      rotates++;
      expect(new URLSearchParams(String(init.body)).get("refresh_token")).toBe("only-once");
      expect(f.data.get("oauthPair")).toBe("null");
      await Bun.sleep(2);
      return tokens();
    }
    expect(url).toBe("https://openapi.zalo.me/v3.0/oa/message/cs");
    expect(new Headers(init.headers).get("access_token")).toBe("new-access");
    sends++;
    return success();
  });
  f.data.set("oauthPair", expired);
  await f.rt.start();
  await Promise.all([f.rt.send(chat, { text: "first" }), f.rt.send(chat, { text: "second" })]);
  await f.rt.stop();
  expect(rotates).toBe(1);
  expect(sends).toBe(2);
  expect(JSON.parse(f.data.get("oauthPair") ?? "null").refresh).toBe("new-refresh");
  const unavailable = fixture(async () => {
    rotates++;
    throw Error("uncertain exchange");
  });
  unavailable.data.set("oauthPair", expired);
  await unavailable.rt.start();
  await expect(unavailable.rt.send(chat, { text: "fail" })).rejects.toThrow();
  await unavailable.rt.stop();
  await unavailable.rt.start();
  await expect(unavailable.rt.send(chat, { text: "retry" })).rejects.toThrow("credentials");
  await unavailable.rt.stop();
  expect(rotates).toBe(2);
});
test("refresh runs before expiry with no outbound messages", async () => {
  let refresh = 0;
  const f = fixture(async () => {
    refresh++;
    return tokens();
  });
  f.data.set(
    "oauthPair",
    JSON.stringify({ access: "a", refresh: "r", expires: Date.now() + 5000 }),
  );
  await f.rt.start();
  for (let i = 0; i < 100 && refresh === 0; i++) await Bun.sleep(2);
  await f.rt.stop();
  expect(refresh).toBe(1);
  expect(JSON.parse(f.data.get("oauthPair") ?? "null").access).toBe("new-access");
});
test("PKCE is per start; state expires, is consumed once, and the token must belong to the registered OA", async () => {
  let grants = 0,
    oa = "other",
    verifier = "";
  const f = fixture(async (url, init) => {
    if (url.endsWith("getoa")) return Response.json({ error: 0, data: { oaid: oa } });
    grants++;
    const b = new URLSearchParams(String(init.body));
    expect(b.get("grant_type")).toBe("authorization_code");
    verifier = b.get("code_verifier") ?? "";
    return tokens();
  });
  await f.rt.start();
  const start = async () => new URL(await f.rt.oauthStart());
  const callback = (u: URL) => {
    const cb = new URL(u.searchParams.get("redirect_uri") ?? "");
    cb.search = new URLSearchParams({
      code: "code",
      oa_id: "456",
      state: u.searchParams.get("state") ?? "",
    }).toString();
    return cb;
  };
  const first = await start(),
    second = await start();
  expect(first.searchParams.get("state")).not.toBe(second.searchParams.get("state"));
  expect(await f.rt.oauthCallback(callback(first))).toBe(false);
  await expect(f.rt.oauthCallback(callback(second))).rejects.toThrow("credentials");
  expect(f.data.get("oauthPair")).toBe("null");
  expect(await f.rt.oauthCallback(callback(second))).toBe(false);
  const third = await start();
  oa = config.oaId;
  const results = await Promise.all([
    f.rt.oauthCallback(callback(third)),
    f.rt.oauthCallback(callback(third)),
  ]);
  expect(results).toEqual([true, false]);
  expect(third.searchParams.get("code_challenge")).toBe(
    createHash("sha256").update(verifier).digest("base64url"),
  );
  expect(grants).toBe(2);
  const last = await start();
  const pending = JSON.parse(f.data.get("oauthPending") ?? "");
  f.data.set("oauthPending", JSON.stringify({ ...pending, until: 0 }));
  expect(await f.rt.oauthCallback(callback(last))).toBe(false);
  await f.rt.stop();
});
test("OA MAC binds exact bytes, app, timestamp and recipient; ACK waits only for durable local receive", async () => {
  const f = fixture(async () => {
    throw Error("no network");
  });
  await f.rt.start();
  const base = {
    app_id: "123",
    timestamp: String(Date.now()),
    sender: { id: String(chat.id) },
    recipient: { id: "456" },
    event_name: "user_send_image",
    message: {
      msg_id: "m",
      text: "hi",
      attachments: [{ type: "image", payload: { url: "https://t.f3.photo.zdn.vn/image" } }],
    },
  };
  const post = async (body = base, tamper = false) => {
    const raw = JSON.stringify(body, null, 1);
    const sig =
      "mac=" +
      createHash("sha256")
        .update(config.appId + raw + body.timestamp + config.oaSecretKey)
        .digest("hex");
    const result = await f.rt.webhook(
      new Request("https://bridge.invalid", {
        method: "POST",
        body: tamper ? `${raw} ` : raw,
        headers: { "Content-Type": "application/json", "X-ZEvent-Signature": sig },
      }),
    );
    return result.status;
  };
  expect(await post(base, true)).toBe(403);
  expect(await post({ ...base, timestamp: "1000000000000" })).toBe(403);
  expect(await post({ ...base, recipient: { id: "457" } })).toBe(403);
  expect(await post({ ...base, app_id: "124" })).toBe(403);
  expect(await post({ ...base, event_name: "oa_send_text" })).toBe(200);
  expect(await post({ ...base, sender: { id: "unknown" } })).toBe(200);
  expect(await post()).toBe(200);
  expect(f.seen).toHaveLength(1);
  expect(f.seen[0]?.media?.[0]?.kind).toBe("image");
  f.ctx.receive = async () => {
    throw Error("unavailable");
  };
  expect(await post()).toBe(503);
  await f.rt.stop();
});
test("OA files use upload tokens and never local paths; recheck permissions after refresh; errors omit provider descriptions", async () => {
  const sent: unknown[] = [];
  let code = 0;
  let allow = true;
  const f = fixture(async (url, init) => {
    if (url.endsWith("access_token")) {
      allow = false;
      return tokens();
    }
    sent.push(JSON.parse(String(init.body)));
    return code
      ? Response.json({ error: code, message: "private upstream data", data: {} })
      : success();
  });
  f.ctx.allowed = () => allow;
  f.data.set("oauthPair", expired);
  await f.rt.start();
  await expect(f.rt.send(chat, { text: "lost access" })).rejects.toThrow("not-allowed");
  expect(sent).toHaveLength(0);
  allow = true;
  await f.rt.send(chat, { text: "", media: { kind: "oa-file", token: "uploaded" } });
  expect(sent[0]).toEqual({
    recipient: { user_id: chat.id },
    message: { attachment: { type: "file", payload: { token: "uploaded" } } },
  });
  await expect(
    f.rt.send({ ...chat, kind: "group" }, { text: "no group-to-DM fallback" }),
  ).rejects.toThrow("not-allowed");
  code = -232;
  await expect(f.rt.send(chat, { text: "test" })).rejects.toThrow("recipient");
  code = -211;
  await expect(f.rt.send(chat, { text: "test" })).rejects.toThrow("quota");
  await f.rt.stop();
});

test("an uncertain background refresh is visible without logging or replaying single-use credentials", async () => {
  const lines: string[] = [];
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    throw new Error("private-canary raw exchange failure");
  });
  f.ctx.diagnostics = new Diagnostics("info", (line) => lines.push(line));
  f.data.set("oauthPair", expired);
  try {
    await f.rt.start();
    for (let i = 0; i < 100 && !lines.length; i++) await Bun.sleep(3);
    expect(lines.map((s) => JSON.parse(s))).toContainEqual(
      expect.objectContaining({
        event: "oa.refresh",
        level: "error",
        outcome: "unconfirmed",
        provider: "zalo-oa",
      }),
    );
    expect(calls).toBe(1);
    expect(f.rt.status().state).toBe("setup_required");
    for (const key of ["private-canary", "old-access", "only-once", config.oaSecretKey])
      expect(lines.join("")).not.toContain(key);
  } finally {
    await f.rt.stop();
  }
});
