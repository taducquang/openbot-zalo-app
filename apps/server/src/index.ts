import { Store, Vault } from "@openbot-zalo/core";

// Foundation only: do not expose admin, provider, or MCP routes before auth exists.
if (import.meta.main) {
  const store = Store.open(process.env.DATA_DIR ?? "data");
  new Vault(store, process.env.ENCRYPTION_KEY);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.PORT ?? 3000),
    fetch(request) {
      if (request.method === "GET" && new URL(request.url).pathname === "/health")
        return Response.json({ ok: true });
      return new Response(null, { status: 404 });
    },
  });
  const stop = async () => {
    await server.stop();
    store.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
