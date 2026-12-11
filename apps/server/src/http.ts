import {
  type Connection,
  type DiagnosticEvent,
  equalSecret,
  InputError,
  jsonBody,
  type Provider,
} from "@openbot-zalo/core";
import { z } from "zod";
import { connectionPattern, providers } from "./config";
import { handleAdminMcp, handleMcp } from "./mcp";
import { chatSchema, type Registry } from "./registry";

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const json = (data: unknown, status = 200) => Response.json(data, { status, headers });
const empty = (status: number) => new Response(null, { status, headers });
const method = (...allowed: string[]) =>
  new Response(null, { status: 405, headers: { ...headers, Allow: allowed.join(", ") } });
function authenticate(req: Request, key: string | undefined) {
  if (req.headers.has("Origin")) throw new InputError(403);
  const auth = req.headers.get("Authorization"),
    api = req.headers.get("X-API-Key");
  if (
    !key ||
    (auth !== null && api !== null) ||
    !equalSecret(key, api ?? /^Bearer ([^\s,]+)$/i.exec(auth ?? "")?.[1] ?? "")
  )
    throw new InputError(401);
}
const isProvider = (s: string | undefined): s is Provider => providers.some((p) => p === s);
const cFrom = (p: string | undefined, id: string | undefined): Connection => {
  if (!isProvider(p) || !id || !connectionPattern.test(id)) throw new InputError(404);
  return { provider: p, connectionId: id };
};
const body = async (req: Request) => (await jsonBody(req, 128 * 1024)).data;
const binding = z.strictObject({
  mode: z.enum(["orchestrator", "direct"]),
  agentId: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((id) => id !== "." && id !== ".."),
  chat: chatSchema.optional(),
});
const permission = z.strictObject({ chat: chatSchema, everyMessage: z.boolean().optional() });
function validate<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new InputError(400);
  return parsed.data;
}
async function admin(reg: Registry, req: Request, parts: string[]) {
  const verb = req.method;
  if (parts.length === 2 && parts[1] === "agents")
    return verb === "GET" ? json(await reg.client.agents()) : method("GET");
  if (parts[1] !== "connections") return empty(404);
  if (parts.length === 2) {
    if (verb === "GET")
      return json(
        reg.store.connections().map((c) => ({
          ...c,
          enabled: !!c.enabled,
          state: reg.runtime(c)?.status().state ?? (c.enabled ? "unavailable" : "stopped"),
        })),
      );
    if (verb !== "POST") return method("GET", "POST");
    reg.configure(await body(req));
    return json({ registered: true, enabled: false }, 201);
  }
  const c = cFrom(parts[2], parts[3]);
  const row = reg.require(c);
  if (parts.length === 4) {
    if (verb !== "GET") return method("GET");
    return json({
      ...c,
      enabled: !!row.enabled,
      state: reg.runtime(c)?.status().state ?? (row.enabled ? "unavailable" : "stopped"),
      allowlist: reg.store.permissions(c),
      routes: reg.store.routes(c),
    });
  }
  if (parts.length !== 5) return empty(404);
  switch (parts[4]) {
    case "enable":
    case "disable":
      if (verb !== "POST") return method("POST");
      await reg.enable(c, parts[4] === "enable");
      return empty(204);
    case "credentials":
      if (verb !== "PUT") return method("PUT");
      reg.configure({ ...c, credentials: await body(req) }, true);
      return empty(204);
    case "allowlist": {
      if (verb === "DELETE") {
        const { chat } = validate(z.strictObject({ chat: chatSchema }), await body(req));
        reg.store.revoke(c, chat);
        return empty(204);
      }
      if (verb !== "PUT") return method("PUT", "DELETE");
      const { chat, everyMessage } = validate(permission, await body(req));
      if (
        (c.provider === "zalo-oa" && chat.kind === "group") ||
        (everyMessage && chat.kind !== "group")
      )
        return empty(400);
      reg.store.allow(c, chat, everyMessage);
      return empty(204);
    }
    case "route": {
      if (verb === "DELETE") {
        const { chat } = validate(z.strictObject({ chat: chatSchema.optional() }), await body(req));
        reg.store.removeRoute(c, chat);
        return empty(204);
      }
      if (verb !== "PUT") return method("PUT", "DELETE");
      const { chat, ...r } = validate(binding, await body(req));
      if (c.provider === "zalo-oa" && chat?.kind === "group") return empty(400);
      reg.store.setRoute(c, r, chat);
      return empty(204);
    }
    case "deliveries": {
      if (verb !== "GET") return method("GET");
      return json(
        reg.store.db
          .query(
            "SELECT key,agent,phase,outcome FROM bridge_jobs WHERE provider=? AND connection=? ORDER BY rowid DESC LIMIT 50",
          )
          .all(c.provider, c.connectionId),
      );
    }
    case "held": {
      if (verb === "GET")
        return json(
          reg.store.db
            .query(
              "SELECT key,agent,outcome FROM bridge_jobs WHERE provider=? AND connection=? AND phase='held'",
            )
            .all(c.provider, c.connectionId),
        );
      if (verb !== "POST") return method("GET", "POST");
      const { key } = validate(
        z.strictObject({
          key: z.string().regex(/^[a-f0-9]{64}$/),
          verifiedAgentIdle: z.literal(true),
        }),
        await body(req),
      );
      const changed = reg.store.db
        .query(
          "UPDATE bridge_jobs SET phase='done',outcome='operator-reconciled',body=NULL,event=NULL,muted=1 WHERE key=? AND provider=? AND connection=? AND phase='held'",
        )
        .run(key, c.provider, c.connectionId).changes;
      return empty(changed ? 204 : 409);
    }
    case "pair": {
      if (verb !== "POST") return method("POST");
      const rt = reg.runtime(c);
      if (!rt?.pair) return empty(409);
      const { state, qr } = await rt.pair();
      return json(qr ? { state, qr } : { state });
    }
    default:
      return empty(404);
  }
}
function endpoint([area, resource, , , op]: string[]): DiagnosticEvent {
  switch (area) {
    case "health":
      return "http.health";
    case "mcp":
      return "http.mcp";
    case "webhooks":
      return "http.webhook";
    case "admin":
      if (resource === "agents") return "admin.agents";
      if (resource !== "connections") return "http.admin";
      switch (op) {
        case "enable":
        case "disable":
        case "credentials":
        case "allowlist":
        case "route":
        case "deliveries":
        case "held":
        case "pair":
          return `admin.${op}`;
        default:
          return "admin.connections";
      }
    default:
      return "http.unknown";
  }
}

async function dispatch(reg: Registry, req: Request, url: URL, parts: string[]) {
  const [area, p, id, action] = parts;
  if (url.search && !(area === "oauth" && action === "callback")) return empty(400); // no URL credentials
  if (url.pathname === "/health") return req.method === "GET" ? json({ ok: true }) : method("GET");
  if (area === "admin") {
    authenticate(req, reg.config.apiKey);
    return await admin(reg, req, parts);
  }
  if (area === "mcp") {
    if (parts.length !== 2) return empty(404);
    if (p === "admin") {
      authenticate(req, reg.config.apiKey);
      return await handleAdminMcp(req, reg);
    }
    if (!isProvider(p)) return empty(404);
    authenticate(req, reg.config.mcpKeys[p]);
    return await handleMcp(req, p, reg);
  }
  if (area === "webhooks" && parts.length === 3) {
    if (req.method !== "POST") return method("POST");
    const rt = reg.runtime(cFrom(p, id));
    if (!rt?.webhook) return empty(404);
    return empty((await rt.webhook(req)).status);
  }
  if (area === "oauth" && p === "zalo-oa" && parts.length === 4) {
    if (action === "start") authenticate(req, reg.config.apiKey);
    const rt = reg.runtime(cFrom(p, id));
    if (!rt?.oauthStart || !rt.oauthCallback) return empty(404);
    if (action === "start")
      return ["GET", "POST"].includes(req.method)
        ? json({ url: await rt.oauthStart() })
        : method("GET", "POST");
    if (action === "callback") {
      if (req.method !== "GET") return method("GET");
      return (await rt.oauthCallback(url)) ? json({ authorized: true }) : empty(403);
    }
  }
  return empty(404);
}

export function handler(reg: Registry) {
  return (req: Request): Promise<Response> =>
    reg.diagnostics.request(async () => {
      const start = performance.now();
      let event: DiagnosticEvent = "http.unknown",
        provider: Provider | undefined;
      try {
        const url = new URL(req.url),
          parts = url.pathname.slice(1).split("/");
        event = endpoint(parts);
        if (parts[0] === "oauth" && parts[1] === "zalo-oa") {
          if (parts[3] === "start") event = "http.oauth-start";
          if (parts[3] === "callback") event = "http.oauth-callback";
        }
        if (parts[0] === "admin" && parts[1] === "connections" && parts.length === 4)
          event = "admin.status";
        const p = parts[0] === "admin" ? parts[2] : parts[1];
        if (isProvider(p)) provider = p;
        const res = await dispatch(reg, req, url, parts);
        if (event !== "http.health" || !res.ok)
          reg.diagnostics.record(event, res.status >= 500 ? "failed" : res.ok ? "ok" : "rejected", {
            provider,
            status: res.status,
            method: req.method,
            elapsed: performance.now() - start,
          });
        return res;
      } catch (error) {
        const status = error instanceof InputError ? error.status : 503;
        reg.diagnostics.record(event, status >= 500 ? "failed" : "rejected", {
          provider,
          status,
          method: req.method,
          elapsed: performance.now() - start,
          error,
        });
        return empty(status); // Never reflect SDK errors, raw URLs, keys or bodies.
      }
    });
}
