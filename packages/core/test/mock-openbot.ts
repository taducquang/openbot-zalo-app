import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Test-only Local Scripts host. Uses real discovery files and an ephemeral loopback port. */
export async function mockOpenBot(dir: string) {
  const token = randomUUID(),
    calls: { path: string; body: unknown }[] = [];
  const keys = new Map<string, string>();
  const pending = {
    prompts: [
      {
        requestId: "ask",
        requiresOpenBot: false,
        questions: [{ id: "build", question: "Which build?" }],
      },
    ],
    approvals: [{ requestId: "confirm", requiresOpenBot: false }],
    browserTakeovers: [{ requestId: "browser", requiresOpenBot: true }],
  };
  const reads = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, host) {
      if (req.headers.has("Origin") || req.headers.get("Host") !== `127.0.0.1:${host.port}`)
        return new Response(null, { status: 403 });
      if (req.headers.get("Authorization") !== `Bearer ${token}`)
        return new Response(null, { status: 401 });
      const path = new URL(req.url).pathname;
      const body = req.headers.get("content-type") === "application/json" ? await req.json() : null;
      calls.push({ path, body });
      if (req.method === "GET") {
        if (path === "/v1/agents") return Response.json([{ id: "ada", name: "Ada", routines: [] }]);
        if (path === "/v1/agents/ada/pending") return Response.json(pending);
        const delivery = path.match(/^\/v1\/agents\/ada\/deliveries\/(.+)$/)?.[1];
        if (delivery && [...keys.values()].includes(delivery)) {
          const done = reads.has(delivery);
          reads.add(delivery);
          return Response.json({
            id: delivery,
            status: done ? "completed" : "running",
            turnId: "turn",
            answer: done ? "done" : null,
            error: null,
          });
        }
      }
      if (req.method === "POST") {
        if (
          path === "/v1/agents/ada/messages" &&
          typeof body?.text === "string" &&
          typeof body?.clientMessageId === "string"
        ) {
          const key = body.clientMessageId,
            delivery = keys.get(key) ?? randomUUID();
          keys.set(key, delivery);
          return Response.json(
            {
              messageId: key,
              deliveries: [
                { id: delivery, recipientAgentId: "ada", status: "queued", position: 1 },
              ],
            },
            { status: 202 },
          );
        }
        if (
          path === "/v1/agents/ada/context/clear" ||
          (path === "/v1/agents/ada/prompts/ask/answer" && body?.answers?.build?.[0] === "Debug") ||
          (path === "/v1/agents/ada/approvals/confirm/respond" &&
            ["accept", "decline"].includes(body?.decision))
        )
          return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    },
  });
  await Promise.all([
    writeFile(join(dir, "url"), server.url.origin, { mode: 0o600 }),
    writeFile(join(dir, "token"), token, { mode: 0o600 }),
  ]);
  return { calls, server };
}
