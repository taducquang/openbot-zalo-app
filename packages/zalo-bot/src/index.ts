import { setTimeout as delay } from "node:timers/promises";
import {
  type Connection,
  type DriverContext,
  equalSecret,
  fetchJson,
  fresh,
  type Http,
  type InboundMessage,
  InputError,
  jsonBody,
  type Media,
  ProviderError,
  type ProviderRuntime,
  textChunks,
} from "@openbot-zalo/core";
import { z } from "zod";

export const botConfig = z.strictObject({
  botId: z.string().min(1).max(256),
  botToken: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[A-Za-z0-9:._-]+$/),
  // Presence selects webhook rather than polling. Do not register/delete provider webhooks implicitly.
  webhookSecret: z
    .string()
    .min(32)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});
const id = z.string().min(1).max(256);
const eventSchema = z.object({
  event_name: z.string(),
  message: z.object({
    message_id: id,
    date: z.number().int(),
    from: z.object({ id, display_name: z.string().optional(), is_bot: z.boolean() }),
    chat: z.object({ id, chat_type: z.enum(["PRIVATE", "GROUP"]) }),
    text: z.string().optional(),
    caption: z.string().optional(),
    photo_url: z.string().optional(),
    file_url: z.string().optional(),
    link_url: z.string().optional(),
    sticker_url: z.string().optional(),
    // Optional structured context. Never infer identity from an @name or quoted text.
    mentions: z.array(z.object({ id })).optional(),
    reply_to_message: z.object({ from: z.object({ id }), text: z.string().optional() }).optional(),
  }),
});
const eventTypes = new Set([
  "message.text.received",
  "message.image.received",
  "message.file.received",
  "message.link.received",
  "message.sticker.received",
]);
function normalize(
  c: Connection,
  botId: string,
  data: unknown,
  webhook: boolean,
): InboundMessage | null {
  if (
    !data ||
    typeof data !== "object" ||
    !("event_name" in data) ||
    typeof data.event_name !== "string"
  )
    throw new InputError(400);
  if (!eventTypes.has(data.event_name)) return null;
  const parsed = eventSchema.safeParse(data);
  if (!parsed.success) throw new InputError(400);
  const { message: m, event_name: type } = parsed.data;
  if (webhook && !fresh(m.date)) throw new InputError(403);
  if (m.from.is_bot || m.from.id === botId) return null;
  const group = m.chat.chat_type === "GROUP";
  if (!group && m.chat.id !== m.from.id) return null;
  const media: Media[] = [];
  if (type === "message.image.received" && m.photo_url)
    media.push({ kind: "image", url: m.photo_url });
  if (type === "message.file.received" && m.file_url) media.push({ kind: "file", url: m.file_url });
  if (type === "message.sticker.received" && m.sticker_url)
    media.push({ kind: "image", url: m.sticker_url });
  const text =
    type === "message.link.received"
      ? [m.caption, m.link_url].filter(Boolean).join("\n")
      : m.text ||
        m.caption ||
        (media.length || type === "message.sticker.received" ? `[${type.split(".")[1]}]` : "");
  if (!text.trim()) return null;
  return {
    provider: c.provider,
    connectionId: c.connectionId,
    chat: { kind: group ? "group" : "dm", id: m.chat.id },
    authorId: m.from.id,
    platformMessageId: m.message_id,
    text,
    selfAuthored: false,
    ...(m.from.display_name && { authorName: m.from.display_name }),
    ...(media.length && { media }),
    mentioned: group && !!m.mentions?.some((x) => x.id === botId),
    replyToBot: m.reply_to_message?.from.id === botId,
    ...(m.reply_to_message?.text && { quote: m.reply_to_message.text }),
  };
}
const reply = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.number().optional(),
});
class NoUpdate extends Error {}
export function createRuntime(ctx: DriverContext, http: Http = fetch) {
  const config = botConfig.parse({
    botId: ctx.secret("botId"),
    botToken: ctx.secret("botToken"),
    ...(ctx.secret("webhookSecret") && { webhookSecret: ctx.secret("webhookSecret") }),
  });
  let active: AbortController | undefined, loop: Promise<void> | undefined;
  let identity: Promise<void> | undefined,
    state = "stopped";
  async function call(method: string, body: object, signal: AbortSignal) {
    signal.throwIfAborted();
    const data = reply.safeParse(
      await fetchJson(http, `https://bot-api.zaloplatforms.com/bot${config.botToken}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(method === "getUpdates" ? 35_000 : 12_000),
        ]),
      }),
    );
    if (!data.success) throw new ProviderError("unavailable");
    if (!data.data.ok) {
      if (method === "getUpdates" && data.data.error_code === 408) throw new NoUpdate();
      throw new ProviderError(data.data.error_code === 429 ? "quota" : "unavailable");
    }
    return data.data.result;
  }
  function identify(signal: AbortSignal) {
    if (!identity)
      identity = call("getMe", {}, signal)
        .then((value) => {
          const info = z.object({ id }).safeParse(value);
          if (!info.success || info.data.id !== config.botId)
            throw new ProviderError("credentials");
          ctx.diagnostics?.record("bot.identity", "ok", { provider: ctx.provider });
        })
        .catch((err) => {
          identity = undefined;
          if (!signal.aborted)
            ctx.diagnostics?.record("bot.identity", "failed", {
              provider: ctx.provider,
              error: err,
            });
          throw err;
        });
    return identity;
  }
  async function poll(signal: AbortSignal) {
    let failures = 0,
      pending: InboundMessage | null = null;
    while (!signal.aborted) {
      try {
        if (!pending) {
          await identify(signal);
          const update = await call("getUpdates", { timeout: "30" }, signal);
          signal.throwIfAborted();
          pending = normalize(ctx, config.botId, update, false);
          ctx.diagnostics?.record("bot.poll", pending ? "received" : "skipped", {
            provider: ctx.provider,
          });
        }
        // If SQLite is temporarily unavailable, retry this event *before* consuming another.
        if (pending && ctx.allowed(pending.chat)) await ctx.receive(pending);
        pending = null;
        failures = 0;
        state = "polling";
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof NoUpdate) {
          state = "polling";
          failures = 0;
          continue;
        }
        ctx.diagnostics?.record("bot.poll", "retrying", { provider: ctx.provider, error: err });
        state = "reconnecting";
        await delay(
          Math.min(60_000, 1000 * 2 ** Math.min(failures++, 6)) * (0.75 + Math.random() / 4),
          undefined,
          { signal },
        ).catch(() => {});
      }
    }
  }
  return {
    async start() {
      if (active) return;
      active = new AbortController();
      state = config.webhookSecret ? "webhook" : "polling";
      if (!config.webhookSecret) loop = poll(active.signal);
    },
    async stop() {
      active?.abort();
      await loop;
      active = undefined;
      loop = undefined;
      identity = undefined;
      state = "stopped";
    },
    status: () => ({ state }),
    async webhook(req) {
      if (!active || active.signal.aborted || !config.webhookSecret)
        return new Response(null, { status: 404 });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      if (!equalSecret(config.webhookSecret, req.headers.get("X-Bot-Api-Secret-Token") ?? "")) {
        ctx.diagnostics?.record("bot.webhook", "rejected", {
          provider: ctx.provider,
          status: 403,
          reason: "authentication",
        });
        return new Response(null, { status: 403 });
      }
      try {
        const { data } = await jsonBody(req);
        const event = normalize(ctx, config.botId, data, true);
        if (!event)
          ctx.diagnostics?.record("bot.webhook", "skipped", {
            provider: ctx.provider,
            reason: "ignored-event",
          });
        else if (ctx.allowed(event.chat)) await ctx.receive(event);
        return new Response(null, { status: 200 });
      } catch (err) {
        const status = err instanceof InputError ? err.status : 503;
        ctx.diagnostics?.record("bot.webhook", status >= 500 ? "failed" : "rejected", {
          provider: ctx.provider,
          status,
          error: err,
          ...(status === 403 && { reason: "stale" }),
        });
        return new Response(null, { status });
      }
    },
    async send(chat, body, stillAuthorized = () => true) {
      const signal = active?.signal;
      const check = () => {
        if (!signal || signal.aborted || !ctx.allowed(chat) || !stillAuthorized())
          throw new ProviderError("not-allowed");
      };
      check();
      if (!signal || (!body.media && !body.text.trim()) || body.media?.kind === "oa-file")
        throw new ProviderError("invalid-message");
      await identify(signal);
      const chunks = [...textChunks(body.text)];
      async function send(method: string, fields: object) {
        check();
        const r = await call(method, { chat_id: chat.id, ...fields }, signal as AbortSignal);
        if (!z.object({ message_id: id }).safeParse(r).success)
          throw new ProviderError("unavailable");
      }
      if (body.media) {
        const caption = chunks.shift();
        await send(body.media.kind === "image" ? "sendPhoto" : "sendFile", {
          [body.media.kind === "image" ? "photo" : "file_url"]: body.media.url,
          ...(caption && { caption }),
        });
      }
      for (const text of chunks) await send("sendMessage", { text });
    },
  } satisfies ProviderRuntime;
}
