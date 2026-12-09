import { Store, Vault } from "@openbot-zalo/core";
import { type Config, configFrom } from "./config";
import { handler } from "./http";
import { lockDataDir } from "./lock";
import { Registry } from "./registry";

export async function startServer(config: Config) {
  const unlock = lockDataDir(config.dataDir);
  let store: Store | undefined, registry: Registry | undefined;
  try {
    store = Store.open(config.dataDir);
    const reg = new Registry(config, store, new Vault(store, config.encryptionKey));
    registry = reg;
    await reg.restore();
    const server = Bun.serve({
      hostname: config.host,
      port: config.port,
      fetch: handler(reg),
      maxRequestBodySize: 256 * 1024,
      idleTimeout: 60,
      development: false,
    });
    let stopped = false,
      pending: Promise<void> | undefined,
      timer: ReturnType<typeof setTimeout> | undefined;
    function tick() {
      if (stopped) return;
      pending = reg.bridge
        .tick()
        .catch(() => {
          console.warn("bridge supervisor temporarily unavailable");
        })
        .finally(() => {
          if (!stopped) timer = setTimeout(tick, 1500);
        });
    }
    tick();
    const db = store;
    let shutdown: Promise<void> | undefined;
    return {
      port: server.port,
      stop() {
        if (!shutdown) {
          stopped = true;
          clearTimeout(timer);
          shutdown = (async () => {
            await server.stop();
            await pending;
            await reg.stop();
            db.close();
            unlock();
          })();
        }
        return shutdown;
      },
    };
  } catch (err) {
    await registry?.stop();
    store?.close();
    unlock();
    throw err;
  }
}
if (import.meta.main) {
  process.umask(0o077);
  try {
    const server = await startServer(configFrom(process.env));
    console.info("Zalo bridge listening", { port: server.port });
    const stop = () => {
      void server.stop().catch(() => {
        console.error("Zalo bridge shutdown failed");
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch {
    console.error(
      "Bridge startup failed. Verify environment, DATA_DIR ownership/mode, single instance and available port.",
    );
    process.exitCode = 1;
  }
}
