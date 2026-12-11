// Only fixed vocabulary crosses this boundary. Never serialize the caller's options, errors,
// request, job, SDK event or runtime state. These routinely contain credentials and chat data.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { BridgeError } from "./errors";
import { InputError, ProviderError } from "./provider-http";
import type { Provider } from "./types";

const events = [
  "service.config",
  "service.listen",
  "service.stop",
  "service.tick",
  "service.fatal",
  "storage.lock",
  "storage.open",
  "storage.vault",
  "storage.secret-read",
  "storage.secret-write",
  "registry.restore",
  "registry.start",
  "registry.stop",
  "http.unknown",
  "http.health",
  "http.admin",
  "http.mcp",
  "http.webhook",
  "http.oauth-start",
  "http.oauth-callback",
  "admin.agents",
  "admin.connections",
  "admin.status",
  "admin.enable",
  "admin.disable",
  "admin.credentials",
  "admin.allowlist",
  "admin.route",
  "admin.deliveries",
  "admin.held",
  "admin.pair",
  "mcp.rpc",
  "client.admin",
  "client.pair",
  "mcp.list_connections",
  "mcp.connection_status",
  "mcp.list_chats",
  "mcp.list_groups",
  "mcp.read_history",
  "mcp.send_text",
  "mcp.send_image",
  "mcp.send_file",
  "mcp.admin_list_connections",
  "mcp.admin_allow_chat",
  "mcp.admin_revoke_chat",
  "mcp.admin_set_enabled",
  "routing.policy",
  "bridge.intake",
  "bridge.prepare",
  "bridge.submit",
  "bridge.poll",
  "bridge.finish",
  "automation.discovery",
  "automation.agents",
  "automation.enqueue",
  "automation.delivery",
  "automation.pending",
  "automation.answer",
  "automation.respond",
  "automation.clear",
  "provider.send",
  "media.stage",
  "media.upload",
  "bot.webhook",
  "oa.webhook",
  "bot.identity",
  "bot.poll",
  "oa.exchange",
  "oa.refresh",
  "personal.login",
  "personal.listener",
  "personal.heartbeat",
  "personal.pair",
  "personal.receive",
] as const;
export type DiagnosticEvent = (typeof events)[number];
const knownEvents: ReadonlySet<string> = new Set(events);
const severity = {
  ok: "debug",
  received: "debug",
  queued: "debug",
  skipped: "debug",
  duplicate: "debug",
  sent: "debug",
  started: "info",
  stopped: "info",
  rejected: "warn",
  retrying: "warn",
  degraded: "warn",
  failed: "error",
  held: "error",
  unconfirmed: "error",
} as const;
type Outcome = keyof typeof severity;
const levels = { off: 0, error: 1, warn: 2, info: 3, debug: 4 };
export type DiagnosticLevel = keyof typeof levels;
export function diagnosticLevel(raw?: string): DiagnosticLevel {
  return raw && Object.hasOwn(levels, raw) ? (raw as DiagnosticLevel) : "info";
}
const reasons = new Set([
  "unexpected",
  "input",
  "configuration",
  "schema",
  "vault",
  "automation",
  "protocol",
  "unavailable",
  "not-allowed",
  "credentials",
  "quota",
  "recipient",
  "invalid-message",
  "storage-busy",
  "lock-unavailable",
  "storage-io",
  "storage-full",
  "storage-permission",
  "storage-constraint",
  "policy",
  "unbound",
  "oversize",
  "denied",
  "ambiguous-receipt",
  "enqueue-unknown",
  "ambiguous-delivery",
  "delivery-gone",
  "outbound-claimed",
  "failed",
  "interrupted",
  "cancelled",
  "completed",
  "setup-required",
  "competing-login",
  "capacity",
  "busy",
  "download",
  "untrusted",
  "timeout",
  "no-answer",
  "tool-error",
  "authentication",
  "stale",
  "identity",
  "ignored-event",
  "port-in-use",
  "missing-file",
  "clear-claimed",
  "clear-denied",
  "stop",
  "no-owned-target",
  "not-offered",
  "stale-delivery",
  "stale-request",
  "invalid-response",
  "response-claimed",
]);
function classify(error: unknown): string {
  if (error instanceof BridgeError) return error.code;
  if (error instanceof ProviderError) return error.reason;
  if (error instanceof InputError) return "input";
  if (error instanceof Error && "code" in error) {
    switch (error.code) {
      case "EADDRINUSE":
        return "port-in-use";
      case "ENOENT":
        return "missing-file";
      case "SQLITE_BUSY":
      case "SQLITE_LOCKED":
        return "storage-busy";
      case "SQLITE_FULL":
      case "ENOSPC":
        return "storage-full";
      case "SQLITE_READONLY":
      case "EACCES":
      case "EPERM":
        return "storage-permission";
      case "SQLITE_IOERR":
      case "SQLITE_CANTOPEN":
      case "SQLITE_CORRUPT":
        return "storage-io";
      case "SQLITE_CONSTRAINT":
        return "storage-constraint";
    }
  }
  return "unexpected";
}
interface Fields {
  method?: string;
  elapsed?: number;
  provider?: Provider | undefined;
  reason?: string;
  error?: unknown;
  status?: number;
}
interface Context {
  request?: string;
  job?: string;
  provider?: Provider;
}

export class Diagnostics {
  private readonly scope = new AsyncLocalStorage<Context>();
  private readonly salt = randomBytes(32);
  // Keys contain only allowlisted labels, not request, connection or job identifiers.
  private windows = new Map<string, { start: number; count: number; suppressed: number }>();
  constructor(
    readonly level: DiagnosticLevel = "info",
    private readonly sink: (line: string) => void = console.info,
    private readonly now = Date.now,
  ) {}

  request<T>(fn: () => T): T {
    return this.level === "off" ? fn() : this.scope.run({ request: randomUUID() }, fn);
  }
  job<T>(provider: Provider, key: string, fn: () => T): T {
    if (this.level === "off") return fn();
    // Same durable job across worker ticks; deliberately unlinkable across service restarts.
    const job = createHmac("sha256", this.salt).update(key).digest("hex").slice(0, 20);
    return this.scope.run({ ...this.scope.getStore(), provider, job }, fn);
  }
  detached<T>(fn: () => T): T {
    return this.scope.exit(fn);
  }

  record(event: DiagnosticEvent, outcome: Outcome, fields: Fields = {}) {
    try {
      if (
        !knownEvents.has(event) ||
        typeof outcome !== "string" ||
        !Object.hasOwn(severity, outcome)
      )
        return;
      const level = severity[outcome];
      if (levels[level] > levels[this.level]) return;
      const ctx = this.scope.getStore(),
        p = fields.provider ?? ctx?.provider;
      const provider = p === "zalo-bot" || p === "zalo-oa" || p === "zalo-personal" ? p : undefined;
      const raw = fields.reason ?? ("error" in fields ? classify(fields.error) : undefined);
      const reason = raw === undefined ? undefined : reasons.has(raw) ? raw : "other";
      const code =
        fields.status ??
        (fields.error instanceof BridgeError || fields.error instanceof InputError
          ? fields.error.status
          : undefined);
      const status =
        typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599
          ? code
          : undefined;
      const now = this.now();
      const key = [event, outcome, provider, reason].join(":");
      let bucket = this.windows.get(key),
        suppressed: number | undefined;
      if (!bucket || now - bucket.start >= 10000 || now < bucket.start) {
        suppressed = bucket?.suppressed || undefined;
        bucket = { start: now, count: 0, suppressed: 0 };
        this.windows.set(key, bucket);
      }
      if (bucket.count >= 20) {
        bucket.suppressed++;
        return;
      }
      bucket.count++;
      this.sink(
        JSON.stringify({
          source: "openbot-zalo",
          time: new Date(now).toISOString(),
          level,
          event,
          outcome,
          provider,
          method:
            fields.method &&
            ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS", "PATCH"].includes(fields.method)
              ? fields.method
              : undefined,
          ms:
            typeof fields.elapsed === "number" && Number.isFinite(fields.elapsed)
              ? Math.max(0, Math.min(86400000, Math.round(fields.elapsed)))
              : undefined,
          reason,
          status,
          request: ctx?.request,
          job: ctx?.job,
          suppressed,
        }),
      );
    } catch {
      /* Logging must never change delivery/retry decisions or reflect a sink error. */
    }
  }
  async observe<T>(
    event: DiagnosticEvent,
    action: () => Promise<T>,
    provider?: Provider,
  ): Promise<T> {
    if (this.level === "off") return action();
    const start = performance.now();
    try {
      const value = await action();
      this.record(event, event === "provider.send" ? "sent" : "ok", {
        provider,
        elapsed: performance.now() - start,
      });
      return value;
    } catch (error) {
      // A transport error is not proof that an outbound side effect did not happen.
      const uncertain =
        event === "provider.send" ||
        (event === "automation.enqueue" &&
          !(error instanceof BridgeError && error.status && error.status < 500));
      this.record(event, uncertain ? "unconfirmed" : "failed", {
        provider,
        error,
        elapsed: performance.now() - start,
      });
      throw error;
    }
  }
}
export const noDiagnostics = new Diagnostics("off");
