import { createHash } from "node:crypto";
import {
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
import { OAuth, oaConfig } from "./oauth";

export { oaConfig } from "./oauth";

const identity = z.object({ id: z.string().min(1).max(256) });
const header = z.object({
  app_id: z.string(),
  timestamp: z.union([z.string().regex(/^\d{13}$/), z.number().int()]),
  event_name: z.string(),
});
const incoming = z.object({
  sender: identity,
  recipient: identity,
  message: z.object({
    msg_id: z.string().min(1).max(256),
    text: z.string().optional(),
    quote_msg_id: z.string().optional(),
    attachments: z
      .array(
        z.object({
          type: z.string(),
          payload: z.object({ url: z.string().optional(), id: z.string().optional() }),
        }),
      )
      .optional(),
  }),
});
const events = new Set([
  "user_send_text",
  "user_send_image",
  "user_send_link",
  "user_send_sticker",
  "user_send_file",
]);
export function createRuntime(ctx: DriverContext, http: Http = fetch) {
  const config = oaConfig.parse({
    appId: ctx.secret("appId"),
    oaId: ctx.secret("oaId"),
    appSecret: ctx.secret("appSecret"),
    oaSecretKey: ctx.secret("oaSecretKey"),
  });
  const auth = new OAuth(ctx, config, http);
  let active = false;
  function reject(status: number, reason: "input" | "authentication" | "stale" | "identity") {
    ctx.diagnostics?.record("oa.webhook", "rejected", { provider: ctx.provider, status, reason });
    return new Response(null, { status });
  }
  return {
    async start() {
      auth.start();
      active = true;
    },
    async stop() {
      active = false;
      await auth.stop();
    },
    status: () => ({ state: auth.state() }),
    async oauthStart() {
      return auth.authorize();
    },
    oauthCallback: (url: URL) => auth.callback(url),
    async webhook(req: Request) {
      if (!active) return new Response(null, { status: 404 });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const signature = req.headers.get("X-ZEvent-Signature") ?? "";
      if (!/^mac=[a-f0-9]{64}$/.test(signature)) return reject(403, "authentication");
      try {
        const { raw, data } = await jsonBody(req);
        const h = header.safeParse(data);
        if (!h.success) return reject(400, "input");
        const { app_id, timestamp, event_name } = h.data;
        const digest = createHash("sha256")
          .update(config.appId)
          .update(raw)
          .update(String(timestamp))
          .update(config.oaSecretKey)
          .digest("hex");
        if (!equalSecret(`mac=${digest}`, signature)) return reject(403, "authentication");
        if (!fresh(Number(timestamp))) return reject(403, "stale");
        if (app_id !== config.appId) return reject(403, "identity");
        if (!events.has(event_name)) {
          ctx.diagnostics?.record("oa.webhook", "skipped", {
            provider: ctx.provider,
            reason: "ignored-event",
          });
          return new Response(null, { status: 200 }); // includes OA's own sends
        }
        const parsed = incoming.safeParse(data);
        if (!parsed.success) return reject(400, "input");
        const { recipient, sender, message } = parsed.data;
        if (recipient.id !== config.oaId) return reject(403, "identity");
        const chat = { kind: "dm", id: sender.id } as const;
        if (sender.id === config.oaId || !ctx.allowed(chat))
          return new Response(null, { status: 200 });
        const media: Media[] = [],
          parts: string[] = [];
        if (message.text) parts.push(message.text);
        for (const a of (message.attachments ?? []).slice(0, 4)) {
          if ((a.type === "file" || a.type === "image") && a.payload.url)
            media.push({ kind: a.type, url: a.payload.url });
          if (a.type === "link" && a.payload.url) parts.push(a.payload.url); // external text, never fetched
          if (a.type === "sticker")
            parts.push(`[sticker${a.payload.id ? ` ${a.payload.id}` : ""}]`);
        }
        const text =
          parts.join("\n") || (event_name === "user_send_text" ? "" : `[${event_name.slice(10)}]`);
        if (text.trim()) {
          const event: InboundMessage = {
            provider: ctx.provider,
            connectionId: ctx.connectionId,
            chat,
            authorId: sender.id,
            platformMessageId: message.msg_id,
            selfAuthored: false,
            text,
            ...(message.quote_msg_id && { quote: message.quote_msg_id }),
            ...(media.length && { media }),
          };
          await ctx.receive(event); // ACK the local durable inbox, never wait for OpenBot or CDN requests
        }
        return new Response(null, { status: 200 });
      } catch (err) {
        const status = err instanceof InputError ? err.status : 503;
        ctx.diagnostics?.record("oa.webhook", status >= 500 ? "failed" : "rejected", {
          provider: ctx.provider,
          status,
          error: err,
        });
        return new Response(null, { status });
      }
    },
    async send(chat, body, stillAuthorized = () => true) {
      const check = () => {
        if (!active || chat.kind !== "dm" || !ctx.allowed(chat) || !stillAuthorized())
          throw new ProviderError("not-allowed");
      };
      check();
      const send = async (message: object) => {
        const access_token = await auth.access();
        check();
        const r = z
          .object({
            error: z.number(),
            data: z.object({ message_id: z.string().min(1).optional() }).nullish(),
          })
          .safeParse(
            await fetchJson(http, "https://openapi.zalo.me/v3.0/oa/message/cs", {
              method: "POST",
              headers: { access_token, "Content-Type": "application/json" },
              body: JSON.stringify({ recipient: { user_id: chat.id }, message }),
            }),
          );
        if (!r.success) throw new ProviderError("unavailable");
        const code = r.data.error;
        if (code !== 0 || !r.data.data?.message_id)
          throw new ProviderError(
            [-211, -218].includes(code)
              ? "quota"
              : [-213, -230, -232].includes(code)
                ? "recipient"
                : [-216, -220].includes(code)
                  ? "credentials"
                  : "unavailable",
          );
      };
      if (body.media?.kind === "file" || (!body.media && !body.text.trim()))
        throw new ProviderError("invalid-message");
      const chunks = [...textChunks(body.text)];
      if (body.media?.kind === "oa-file")
        await send({ attachment: { type: "file", payload: { token: body.media.token } } });
      if (body.media?.kind === "image") {
        const caption = chunks.shift();
        await send({
          ...(caption && { text: caption }),
          attachment: {
            type: "template",
            payload: {
              template_type: "media",
              elements: [{ media_type: "image", url: body.media.url }],
            },
          },
        });
      }
      for (const text of chunks) await send({ text });
    },
  } satisfies ProviderRuntime;
}
