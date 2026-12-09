import {
  CloseReason,
  type Credentials,
  type Message,
  LoginQRCallbackEventType as Qr,
  ThreadType,
} from "zca-js";
import { noDiagnostics } from "../../core/src/diagnostics";
import type { Chat, DriverContext, ProviderRuntime } from "../../core/src/types";
import { readSession, sessionKey } from "./credentials";
import { normalize } from "./message";
import type { Client, Session } from "./sdk";
import { upload } from "./upload";

const defaults = {
  pace: 2000,
  backoff: 1000,
  heartbeat: 60_000,
  timeout: 20_000,
  random: Math.random,
};
class PersonalError extends Error {
  override name = "PersonalError";
}
export function makeRuntime(
  ctx: DriverContext,
  sdk: Client,
  options = defaults,
): Required<Pick<ProviderRuntime, "start" | "stop" | "status" | "pair" | "send">> {
  let state = "stopped",
    detail = "",
    generation = 0,
    failures = 0;
  let api: Session | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let qr: string | undefined, abortQR: (() => unknown) | undefined;
  let queue = Promise.resolve(),
    queued = 0,
    nextSend = 0;
  const diagnostics = ctx.diagnostics ?? noDiagnostics;
  const fields = { provider: ctx.provider };
  function report(s: string, d = "") {
    if (s !== state) {
      if (s === "setup_required" || s === "unpaired")
        diagnostics.record("personal.login", "degraded", { ...fields, reason: "setup-required" });
      else if (s === "pair_failed") diagnostics.record("personal.pair", "failed", fields);
      else if (s === "disconnected")
        diagnostics.record("personal.listener", "degraded", {
          ...fields,
          reason: "competing-login",
        });
      else if (s === "connected") diagnostics.record("personal.listener", "started", fields);
    }
    state = s;
    detail = d;
  }
  function after(ms: number, fn: () => void) {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
    timer.unref();
  }
  function reset() {
    ++generation;
    clearTimeout(timer);
    qr = undefined;
    const abort = abortQR,
      old = api;
    abortQR = undefined;
    api = undefined;
    abort?.();
    old?.listener.stop();
  }
  function retry(
    id: number,
    event: "personal.heartbeat" | "personal.listener" | "personal.login",
    error?: unknown,
  ) {
    if (id !== generation) return;
    diagnostics.record(event, "retrying", error === undefined ? fields : { ...fields, error });
    reset();
    report("reconnecting");
    const delay = Math.min(60_000, options.backoff * 2 ** Math.min(failures++, 10));
    after(delay * (0.5 + options.random() * 0.5), () => void connect());
  }
  function listen(session: Session, id: number, credentials?: Credentials) {
    if (id !== generation) return;
    const ownId = session.getOwnId();
    if (typeof ownId !== "string" || !ownId || ownId === "0")
      throw new PersonalError("Missing account identity");
    if (ctx.claimIdentity && !ctx.claimIdentity(ownId)) {
      reset();
      report("setup_required", "Account does not match the registered connection");
      return;
    }
    if (credentials) ctx.save(sessionKey, JSON.stringify(credentials));
    api = session;
    report("connecting");
    const ws = session.listener;
    const beat = async () => {
      if (id !== generation) return;
      after(options.timeout, () => retry(id, "personal.heartbeat"));
      try {
        await session.keepAlive();
        if (id !== generation) return;
        failures = 0;
        detail = `Last heartbeat: ${new Date().toISOString()}`;
        after(options.heartbeat, () => void beat());
      } catch (error) {
        retry(id, "personal.heartbeat", error);
      }
    };
    ws.on("connected", () => {
      if (id !== generation) return;
      report("connected");
      after(options.heartbeat, () => void beat());
    });
    ws.on("closed", (reason) => {
      if (id !== generation) return;
      if (reason === CloseReason.DuplicateConnection || reason === CloseReason.KickConnection) {
        reset();
        report("disconnected", "Resolve competing login or kick before restarting");
      } else retry(id, "personal.listener");
    });
    // Keep an error handler on retired emitters (late Node 'error' events throw otherwise).
    ws.on("error", (error) => retry(id, "personal.listener", error));
    ws.on("message", async (m: Message) => {
      if (id !== generation || state !== "connected") return;
      try {
        const event = normalize(ctx, ownId, m);
        if (event && ctx.allowed(event.chat)) await ctx.receive(event);
      } catch (error) {
        if (id === generation) {
          detail = "Inbound delivery failed";
          diagnostics.record("personal.receive", "failed", { ...fields, error });
        }
      }
    });
    after(options.timeout, () => retry(id, "personal.listener"));
    ws.start({ retryOnClose: false });
  }
  async function connect() {
    const id = ++generation;
    report("connecting");
    let credentials: Credentials;
    try {
      const raw = ctx.secret(sessionKey);
      if (raw === null) {
        report("unpaired");
        return;
      }
      credentials = readSession(raw);
    } catch {
      report("setup_required", "Cannot read session credentials");
      return;
    }
    try {
      listen(await sdk.login(credentials), id);
    } catch (error) {
      retry(id, "personal.login", error);
    }
  }
  async function pairLogin(id: number) {
    let credentials: Credentials | undefined;
    try {
      const session = await sdk.loginQR({}, (event) => {
        if (id !== generation) {
          event.actions?.abort();
          return;
        }
        switch (event.type) {
          case Qr.QRCodeGenerated:
            abortQR = event.actions.abort;
            qr = `data:image/png;base64,${event.data.image}`;
            break;
          case Qr.QRCodeScanned:
            qr = undefined;
            report("confirm_on_phone");
            break;
          case Qr.QRCodeExpired:
          case Qr.QRCodeDeclined:
            reset();
            report("pair_failed", "QR expired or declined");
            break;
          case Qr.GotLoginInfo:
            qr = undefined;
            credentials = event.data;
            break;
        }
      });
      if (id !== generation) return;
      qr = undefined;
      abortQR = undefined;
      if (!credentials) throw new PersonalError("Missing session");
      listen(session, id, credentials);
    } catch {
      if (id === generation) {
        reset();
        report("pair_failed", "Pairing failed; retry from protected setup");
      }
    }
  }
  function allowed(chat: Chat) {
    if (!ctx.allowed(chat)) throw new PersonalError("Chat not allowlisted");
  }
  return {
    async start() {
      if (
        ["stopped", "unpaired", "disconnected", "setup_required", "pair_failed"].includes(state)
      ) {
        failures = 0;
        void connect(); // Account login must not block the HTTP listener or other providers.
      }
    },
    async stop() {
      reset();
      failures = 0;
      report("stopped");
    },
    status() {
      return detail ? { state, detail } : { state };
    },
    async pair() {
      if (["stopped", "unpaired", "setup_required"].includes(state)) {
        reset();
        report("pairing");
        const id = generation;
        after(120_000, () => {
          reset();
          report("pair_failed", "Pairing timed out");
        });
        diagnostics.detached(() => void pairLogin(id));
      }
      return qr ? { state, qr } : { state };
    },
    async send(chat, body, stillAuthorized = () => true) {
      const dest = { ...chat },
        text = body.text,
        id = generation,
        session = api;
      allowed(dest);
      const media = body.media;
      if (media?.kind === "oa-file" || (!media && !text?.trim()) || (media && !ctx.loadUpload))
        throw new PersonalError("Message type unavailable");
      if (!session || state !== "connected") throw new PersonalError("Account is offline");
      if (queued >= 20) throw new PersonalError("Send queue is full");
      queued++;
      const task = queue
        .then(async () => {
          if (id !== generation) throw new PersonalError("Connection changed");
          const delay = nextSend - performance.now();
          if (delay > 0) await Bun.sleep(Math.ceil(delay));
          if (id !== generation || state !== "connected")
            throw new PersonalError("Account is offline");
          allowed(dest);
          if (!stillAuthorized()) throw new PersonalError("Binding changed");
          try {
            const attachment = media ? await upload(ctx, media) : undefined;
            if (id !== generation || state !== "connected" || !stillAuthorized())
              throw new PersonalError("Connection changed");
            allowed(dest);
            nextSend = performance.now() + options.pace;
            await session.sendMessage(
              attachment ? { msg: text, attachments: [attachment] } : text,
              dest.id,
              dest.kind === "group" ? ThreadType.Group : ThreadType.User,
            );
          } catch {
            throw new PersonalError("Personal message send failed");
          }
        })
        .finally(() => {
          queued--;
        });
      // Each caller observes its own error; a rejected send must not poison the queue.
      queue = task.catch(() => {});
      return task;
    },
  };
}
