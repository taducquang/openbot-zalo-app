import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { noDiagnostics } from "./diagnostics";
import { BridgeError } from "./errors";

const id = z.string().min(1);
const delivery = z.object({
  id,
  status: z.enum([
    "queued",
    "starting",
    "running",
    "completed",
    "failed",
    "interrupted",
    "cancelled",
  ]),
  turnId: z.string().nullable(),
  answer: z.string().nullable(),
  error: z.string().nullable(),
});
const pendingItem = z.looseObject({ requestId: id, requiresOpenBot: z.boolean().optional() });
const pending = z.object({
  prompts: z.array(pendingItem),
  approvals: z.array(pendingItem),
  browserTakeovers: z.array(pendingItem),
});
const receipt = z.object({
  messageId: id,
  deliveries: z.array(z.object({ id, recipientAgentId: id })),
});
const ok = z.object({ ok: z.literal(true) });
function segment(value: string) {
  if (!value || value === "." || value === "..")
    throw new BridgeError("protocol", "Invalid Local Scripts path segment");
  return encodeURIComponent(value);
}
const agentPath = (agent: string) => `/v1/agents/${segment(agent)}`;
export class OpenBotAutomationClient {
  constructor(
    readonly dir = process.env.OPENBOT_AUTOMATION_DIR,
    private diagnostics = noDiagnostics,
  ) {}
  private async request<T>(
    schema: z.ZodType<T>,
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
  ): Promise<T> {
    if (!this.dir)
      throw new BridgeError(
        "configuration",
        "Set OPENBOT_AUTOMATION_DIR to the Local Scripts directory",
      );
    let url: string, token: string;
    try {
      const dir = this.dir;
      const read = (file: string) => readFile(join(dir, file), "utf8").then((s) => s.trim());
      [url, token] = await Promise.all([read("url"), read("token")]);
    } catch {
      this.diagnostics.record("automation.discovery", "failed", { reason: "unavailable" });
      throw new BridgeError("automation", "Local Scripts discovery files unavailable");
    }
    if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(url) || !token || /\s/.test(token))
      throw new BridgeError("configuration", "Invalid Local Scripts discovery files");
    let response: Response;
    try {
      response = await fetch(url + path, {
        method,
        redirect: "error",
        verbose: false,
        proxy: false,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? null : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new BridgeError("automation", "Local Scripts request unavailable");
    }
    if (!response.ok)
      throw new BridgeError(
        "automation",
        `Local Scripts returned HTTP ${response.status}`,
        response.status,
      );
    try {
      return schema.parse(await response.json());
    } catch {
      throw new BridgeError("protocol", "Unexpected Local Scripts response");
    }
  }
  agents() {
    return this.diagnostics.observe("automation.agents", () =>
      this.request(z.array(z.object({ id, name: z.string() })), "/v1/agents"),
    );
  }
  enqueue(agent: string, text: string, clientMessageId: string) {
    return this.diagnostics.observe("automation.enqueue", async () => {
      const result = await this.request(receipt, `${agentPath(agent)}/messages`, "POST", {
        text,
        clientMessageId,
      });
      const [match] = result.deliveries;
      if (result.deliveries.length !== 1 || !match || match.recipientAgentId !== agent)
        throw new BridgeError("protocol", "No unique receipt for target agent");
      return match.id;
    });
  }
  delivery(agent: string, key: string) {
    return this.diagnostics.observe("automation.delivery", () =>
      this.request(delivery, `${agentPath(agent)}/deliveries/${segment(key)}`),
    );
  }
  pending(agent: string) {
    return this.diagnostics.observe("automation.pending", () =>
      this.request(pending, `${agentPath(agent)}/pending`),
    );
  }
  answer(agent: string, key: string, answers: Record<string, string[]>) {
    return this.diagnostics.observe("automation.answer", () =>
      this.request(ok, `${agentPath(agent)}/prompts/${segment(key)}/answer`, "POST", { answers }),
    );
  }
  respond(agent: string, key: string, decision: "accept" | "decline") {
    return this.diagnostics.observe("automation.respond", () =>
      this.request(ok, `${agentPath(agent)}/approvals/${segment(key)}/respond`, "POST", {
        decision,
      }),
    );
  }
  clear(agent: string) {
    return this.diagnostics.observe("automation.clear", () =>
      this.request(ok, `${agentPath(agent)}/context/clear`, "POST"),
    );
  }
  /** Bounded wait; expiry does not cancel work in OpenBot. */
  async wait(agent: string, key: string, { attempts = 60, intervalMs = 1000 } = {}) {
    for (let i = 0; i < attempts; i++) {
      try {
        const state = await this.delivery(agent, key);
        if (!["queued", "starting", "running"].includes(state.status)) return state;
      } catch (error) {
        // A restart can briefly remove discovery files or invalidate the old token.
        if (
          !(error instanceof BridgeError) ||
          error.code !== "automation" ||
          (error.status !== undefined && error.status !== 401) ||
          i + 1 === attempts
        )
          throw error;
      }
      if (i + 1 < attempts) await Bun.sleep(intervalMs);
    }
    throw new BridgeError("automation", "Delivery wait expired");
  }
}
