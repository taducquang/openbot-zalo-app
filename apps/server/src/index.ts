import {
  type DiagnosticEvent,
  Diagnostics,
  diagnosticLevel,
  Store,
  Vault,
} from "@openbot-zalo/core";
import { type Config, configFrom } from "./config";
import { handler } from "./http";
import { lockDataDir } from "./lock";
import { Registry } from "./registry";

export async function startServer(config: Config, diagnostics = new Diagnostics(config.logLevel)) {
  let startup: DiagnosticEvent = "storage.lock";
  let unlock: (() => void) | undefined;
  let store: Store | undefined, registry: Registry | undefined;
  try {
    unlock = lockDataDir(config.dataDir);
    const releaseLock = unlock;
    startup = "storage.open";
    store = Store.open(config.dataDir);
    startup = "storage.vault";
    const reg = new Registry(
      config,
      store,
      new Vault(store, config.encryptionKey, diagnostics),
      undefined,
      diagnostics,
    );
    registry = reg;
    startup = "registry.restore";
    await reg.restore();
    startup = "service.listen";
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
        .catch((error) => {
          diagnostics.record("service.tick", "failed", { error });
        })
        .finally(() => {
          if (!stopped) timer = setTimeout(tick, 1500);
        });
    }
    diagnostics.record("service.listen", "started");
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
            releaseLock();
            diagnostics.record("service.stop", "stopped");
          })().catch((error) => {
            diagnostics.record("service.stop", "failed", { error });
            throw error;
          });
        }
        return shutdown;
      },
    };
  } catch (err) {
    diagnostics.record(startup, "failed", { error: err });
    await registry?.stop();
    store?.close();
    unlock?.();
    throw err;
  }
}
if (import.meta.main) {
  process.umask(0o077);
  const diagnostics = new Diagnostics(diagnosticLevel(process.env.ZALO_LOG_LEVEL));
  // Observe only; leave fatal exit / restart behavior to Bun and the process supervisor.
  process.on("uncaughtExceptionMonitor", (error) =>
    diagnostics.record("service.fatal", "failed", { error }),
  );
  try {
    let config: Config;
    try {
      config = configFrom(process.env);
    } catch (error) {
      diagnostics.record("service.config", "failed", { reason: "configuration" });
      throw error;
    }
    const server = await startServer(config, diagnostics);
    const stop = () => {
      void server.stop().catch(() => {
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch {
    process.exitCode = 1;
  }
}
