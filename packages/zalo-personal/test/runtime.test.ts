import { afterEach, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  CloseReason,
  type Credentials,
  GroupMessage,
  type LoginQRCallback,
  LoginQRCallbackEventType as Qr,
  type TGroupMessage,
  ThreadType,
  UserMessage,
} from "zca-js";
import { Diagnostics } from "../../core/src/diagnostics";
import type { Chat, DriverContext, InboundMessage } from "../../core/src/types";
import { createRuntime } from "../src";
import { makeRuntime } from "../src/runtime";
import type { Client, Session } from "../src/sdk";

const sample = {
  imei: "device",
  userAgent: "browser",
  cookie: [{ key: "fixture", value: "test-only" }],
} satisfies Credentials;
const dm: Chat = { kind: "dm", id: "peer" };
const group: Chat = { kind: "group", id: "room" };
function context() {
  const secrets = new Map<string, string>();
  const ctx = {
    provider: "zalo-personal",
    connectionId: "first",
    publicBaseUrl: "",
    secret: (name: string) => secrets.get(name) ?? null,
    save: mock((k: string, v: string) => {
      secrets.set(k, v);
    }),
    allowed: mock((_chat: Chat) => false),
    receive: mock(async (_event: InboundMessage) => {}),
  } satisfies DriverContext;
  return { ctx, secrets };
}
function fixture(
  options: { pace?: number; backoff?: number; heartbeat?: number; timeout?: number } = {},
  diagnostics?: Diagnostics,
) {
  const { ctx, secrets } = context();
  if (diagnostics) Object.assign(ctx, { diagnostics });
  secrets.set("session", JSON.stringify(sample));
  const ws = Object.assign(new EventEmitter(), {
    start: mock(() => {
      ws.emit("connected");
    }),
    stop: mock(() => {}),
  });
  const api = {
    getOwnId: () => "account",
    listener: ws,
    sendMessage: mock(async (_msg: string | object, _id: string, _type?: ThreadType) => ({
      message: { msgId: 1 },
      attachment: [],
    })),
    keepAlive: mock(async () => ({ config_vesion: 1 })),
  } satisfies Session;
  const paired = Promise.withResolvers<Session>();
  let qrEvent: LoginQRCallback = () => {
    throw Error("Not pairing");
  };
  const sdk = {
    login: mock(async (_credentials: Credentials): Promise<Session> => api),
    loginQR: mock((_opts: Record<string, never>, fn: LoginQRCallback) => {
      qrEvent = fn;
      return paired.promise;
    }),
  } satisfies Client;
  const rt = makeRuntime(ctx, sdk, {
    pace: 2,
    backoff: 50,
    heartbeat: 60_000,
    timeout: 20_000,
    random: () => 0,
    ...options,
  });
  cleanups.push(rt.stop);
  return {
    ctx,
    secrets,
    ws,
    api,
    sdk,
    rt,
    paired,
    emitQR: (...a: Parameters<LoginQRCallback>) => qrEvent(...a),
  };
}
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});
function data(overrides: Partial<TGroupMessage> = {}): TGroupMessage {
  return {
    msgId: "12345",
    uidFrom: "peer",
    idTo: "room",
    content: "hello",
    dName: "Friend",
    ...overrides,
  } as TGroupMessage;
}
async function until(fn: () => boolean) {
  for (let i = 0; i < 200 && !fn(); i++) await Bun.sleep(2);
  expect(fn()).toBe(true);
}

test("unconfigured exported runtime never starts a network login on start", async () => {
  const { ctx } = context();
  const rt = createRuntime(ctx);
  await rt.start();
  expect(rt.status()).toEqual({ state: "unpaired" });
  await rt.stop();
});
test("malformed credentials fail closed and do not leak data or call the SDK", async () => {
  const { ctx, rt, secrets, sdk } = fixture();
  for (const raw of ["bad secret", JSON.stringify({ ...sample, cookie: "raw cookie" })]) {
    secrets.set("session", raw);
    await rt.start();
    expect(rt.status()).toEqual({
      state: "setup_required",
      detail: "Cannot read session credentials",
    });
  }
  expect(sdk.login).not.toHaveBeenCalled();
  expect(ctx.save).not.toHaveBeenCalled();
});
test("restores SDK credentials, checks allowlist and ignores self-authored echoes", async () => {
  const { ws, ctx, sdk, rt } = fixture();
  await rt.start();
  await rt.start();
  expect(sdk.login).toHaveBeenCalledTimes(1);
  expect(sdk.login).toHaveBeenCalledWith(sample);
  expect(ws.start).toHaveBeenCalledWith({ retryOnClose: false });
  ws.emit("message", new UserMessage("account", data()));
  expect(ctx.receive).not.toHaveBeenCalled();
  ctx.allowed.mockReturnValue(true);
  for (const sender of ["0", "account"])
    ws.emit("message", new GroupMessage("account", data({ uidFrom: sender })));
  expect(ctx.receive).not.toHaveBeenCalled();
  ws.emit("message", new UserMessage("account", data({ idTo: "account" })));
  expect(ctx.receive).toHaveBeenCalledWith({
    provider: "zalo-personal",
    connectionId: "first",
    chat: dm,
    authorId: "peer",
    authorName: "Friend",
    platformMessageId: "12345",
    text: "hello",
    selfAuthored: false,
    mentioned: false,
    replyToBot: false,
  });
});
test("group trigger flags come from structured SDK mentions and quotes, not text", async () => {
  const { ws, ctx, rt } = fixture();
  await rt.start();
  ctx.allowed.mockReturnValue(true);
  ws.emit("message", new GroupMessage("account", data({ content: "@account not a real mention" })));
  expect(ctx.receive.mock.calls[0]?.[0]).toMatchObject({
    chat: group,
    mentioned: false,
    replyToBot: false,
  });
  const quote = { ownerId: "account", msg: "quoted" } as NonNullable<TGroupMessage["quote"]>;
  ws.emit(
    "message",
    new GroupMessage(
      "account",
      data({ mentions: [{ uid: "account", pos: 0, len: 8, type: 0 }], quote }),
    ),
  );
  expect(ctx.receive.mock.calls[1]?.[0]).toMatchObject({
    chat: group,
    mentioned: true,
    replyToBot: true,
    quote: "quoted",
  });
  ws.emit("message", new GroupMessage("account", data({ content: { deleteMsg: true } })));
  expect(ctx.receive).toHaveBeenCalledTimes(2);
});
test("outbound rechecks authorization in queue, paces both thread types and survives send failures", async () => {
  const { api, ctx, rt } = fixture({ pace: 25 });
  await rt.start();
  const send = (chat: Chat) => rt.send(chat, { text: "test" });
  await expect(send(dm)).rejects.toThrow("allowlisted");
  ctx.allowed.mockReturnValue(true);
  await send(dm);
  expect(api.sendMessage).toHaveBeenCalledWith("test", "peer", ThreadType.User);
  const denied = send(group);
  ctx.allowed.mockReturnValue(false);
  await expect(denied).rejects.toThrow("allowlisted");
  expect(api.sendMessage).toHaveBeenCalledTimes(1);
  ctx.allowed.mockReturnValue(true);
  const stamps: number[] = [];
  api.sendMessage.mockImplementation(async () => {
    stamps.push(performance.now());
    if (stamps.length === 1) throw Error("private sdk data");
    return { message: { msgId: 1 }, attachment: [] };
  });
  const first = send(dm),
    second = send(group);
  await expect(first).rejects.toThrow("Personal message send failed");
  await second;
  expect(api.sendMessage).toHaveBeenLastCalledWith("test", "room", ThreadType.Group);
  expect((stamps[1] ?? 0) - (stamps[0] ?? 0)).toBeGreaterThanOrEqual(24);
  await expect(
    rt.send(dm, { text: "", media: { kind: "file", url: "file:///etc/passwd" } }),
  ).rejects.toThrow("Message type unavailable");
});
test("coalesces error and close, ignores stale sessions and cancels backoff on stop", async () => {
  const { ws, sdk, rt, ctx } = fixture({ backoff: 6 });
  await rt.start();
  ctx.allowed.mockReturnValue(true);
  ws.emit("error", Error("private"));
  ws.emit("closed", 1006, "private");
  expect(rt.status()).toEqual({ state: "reconnecting" });
  ws.emit("message", new UserMessage("account", data()));
  expect(ctx.receive).not.toHaveBeenCalled();
  await until(() => sdk.login.mock.calls.length === 2);
  expect(rt.status().state).toBe("connected");
  ws.emit("closed", 1006, "");
  await rt.stop();
  await Bun.sleep(10);
  expect(sdk.login).toHaveBeenCalledTimes(2);
  expect(rt.status().state).toBe("stopped");
});
test("reports heartbeat and stops rather than competing with a duplicate web login", async () => {
  const { ws, rt } = fixture({ heartbeat: 5 });
  await rt.start();
  await until(() => rt.status().detail?.startsWith("Last heartbeat") === true);
  ws.emit("closed", CloseReason.DuplicateConnection, "");
  expect(rt.status().state).toBe("disconnected");
});
test("stopped in-flight login cannot start a listener", async () => {
  const { sdk, rt, api, ws } = fixture();
  const pending = Promise.withResolvers<Session>();
  sdk.login.mockImplementationOnce(() => pending.promise);
  const login = rt.start();
  await rt.stop();
  pending.resolve(api);
  await login;
  expect(ws.start).not.toHaveBeenCalled();
});
function generated(abort: () => void) {
  return {
    type: Qr.QRCodeGenerated as const,
    data: {
      image: "cG5n",
      code: "fixture",
      token: "fixture",
      options: { enabledCheckOCR: false, enabledMultiLayer: false },
    },
    actions: {
      abort,
      retry: () => {},
      saveToFile: async () => {
        throw Error("must not write QR");
      },
    },
  };
}
test("single QR flow; no QR in status; atomically saves verified session then listens", async () => {
  const { rt, ctx, sdk, secrets, paired, api, emitQR } = fixture();
  secrets.clear();
  await rt.start();
  await rt.pair();
  emitQR(generated(() => {}));
  expect(await rt.pair()).toEqual({ state: "pairing", qr: "data:image/png;base64,cG5n" });
  expect(rt.status()).toEqual({ state: "pairing" });
  expect(sdk.loginQR).toHaveBeenCalledTimes(1);
  emitQR({
    type: Qr.QRCodeScanned,
    data: { avatar: "", display_name: "" },
    actions: { retry: () => {}, abort: () => {} },
  });
  expect(await rt.pair()).toEqual({ state: "confirm_on_phone" });
  emitQR({ type: Qr.GotLoginInfo, data: sample, actions: null });
  expect(ctx.save).not.toHaveBeenCalled();
  paired.resolve(api);
  await until(() => rt.status().state === "connected");
  expect(ctx.save).toHaveBeenCalledTimes(1);
  expect(JSON.parse(secrets.get("session") ?? "null")).toEqual(sample);
});
for (const type of [Qr.QRCodeDeclined, Qr.QRCodeExpired] as const) {
  test(`QR ${Qr[type]} clears QR and cannot persist a late login`, async () => {
    const { rt, ctx, api, paired, emitQR } = fixture();
    await rt.pair();
    const abort = mock(() => {});
    emitQR(generated(abort));
    emitQR(
      type === Qr.QRCodeDeclined
        ? { type, data: { code: "" }, actions: { retry: () => {}, abort } }
        : { type, data: null, actions: { retry: () => {}, abort } },
    );
    expect(abort).toHaveBeenCalledTimes(1);
    emitQR({ type: Qr.GotLoginInfo, data: sample, actions: null });
    paired.resolve(api);
    await Promise.resolve();
    expect(ctx.save).not.toHaveBeenCalled();
    expect(await rt.pair()).toEqual({ state: "pair_failed" });
  });
}

test("personal media stays within the allowed thread and only passes buffers to the SDK", async () => {
  const { ctx, api, rt, ws } = fixture();
  ctx.allowed.mockReturnValue(true);
  const context: DriverContext = ctx;
  context.loadUpload = async () => Buffer.from("hello");
  await rt.start();
  const url = "https://f10-zpcloud.zdn.vn/f.txt";
  ws.emit(
    "message",
    new GroupMessage(
      "account",
      data({ msgType: "share.file", content: { fileUrl: url, title: "Notes" } }),
    ),
  );
  expect(ctx.receive.mock.calls[0]?.[0]).toMatchObject({
    text: "Notes",
    media: [{ kind: "file", url }],
  });
  await rt.send(dm, { text: "caption", media: { kind: "file", url } });
  expect(api.sendMessage.mock.calls[0]?.[0]).toEqual({
    msg: "caption",
    attachments: [
      { data: Buffer.from("hello"), filename: "document.txt", metadata: { totalSize: 5 } },
    ],
  });
  context.loadUpload = async () => {
    ctx.allowed.mockReturnValue(false);
    return Buffer.from("no");
  };
  await expect(rt.send(dm, { text: "", media: { kind: "file", url } })).rejects.toThrow();
  expect(api.sendMessage).toHaveBeenCalledTimes(1);
});

test("personal SDK inbound errors and listener reconnects log categories, never SDK payloads", async () => {
  const lines: string[] = [];
  const f = fixture({}, new Diagnostics("info", (s) => lines.push(s)));
  await f.rt.start();
  await until(() => f.rt.status().state === "connected");
  f.ctx.allowed.mockReturnValue(true);
  f.ctx.receive.mockRejectedValueOnce(new Error("private-canary inbound error"));
  f.ws.emit(
    "message",
    new UserMessage("account", data({ idTo: "account", content: "private-canary text" })),
  );
  await until(() => lines.some((l) => JSON.parse(l).event === "personal.receive"));
  f.ws.emit("error", new Error("private-canary session, cookie and peer"));
  const rows = lines.map((l) => JSON.parse(l));
  expect(rows).toContainEqual(
    expect.objectContaining({
      event: "personal.receive",
      outcome: "failed",
      provider: "zalo-personal",
    }),
  );
  expect(rows).toContainEqual(
    expect.objectContaining({
      event: "personal.listener",
      outcome: "retrying",
      provider: "zalo-personal",
    }),
  );
  expect(lines.join("")).not.toContain("private-canary");
  expect(lines.join("")).not.toContain(sample.cookie[0]?.value ?? "test-only");
});
