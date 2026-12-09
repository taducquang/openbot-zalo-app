// Standalone by design: operators on v0.1.0 can pass this file to `bun -` inside the sidecar.
// Do not use Store.open (it runs migrations), load the vault, or include raw rows/errors in output.
import { Database } from "bun:sqlite";
import { join } from "node:path";

const phases = new Set(["waiting", "submit", "poll", "held", "done"]);
const outcomes = new Set([
  "unbound",
  "denied",
  "oversize",
  "unavailable",
  "enqueue-unknown",
  "ambiguous-receipt",
  "ambiguous-delivery",
  "delivery-gone",
  "outbound-claimed",
  "sent",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "http-400",
  "http-401",
  "http-403",
  "http-404",
  "http-413",
  "http-415",
  "http-429",
  "operator-reconciled",
]);
const maxSamples = 8;

// One explicit, bounded capture, not a background service. Only this function's output is a report.
export async function traceBot(
  dir: string,
  connection: string | null,
  write: (line: string) => void = console.log,
  pause = () => Bun.sleep(2000),
): Promise<boolean> {
  const log = (line: string) => write(`zalo-trace ${line}`);
  let db: Database | undefined;
  try {
    db = new Database(join(dir, "openbot-zalo.db"), { readonly: true, strict: true });
    const bots = db
      .query<{ connectionId: string; enabled: number }, [string | null, string | null]>(
        "SELECT connectionId,enabled FROM connections WHERE provider='zalo-bot' AND (? IS NULL OR connectionId=?) LIMIT 2",
      )
      .all(connection, connection);
    const [bot] = bots;
    if (!bot || bots.length !== 1 || !bot.enabled) {
      log(!bot ? "bot=not-registered" : bots.length > 1 ? "bot=select-locally" : "bot=disabled");
      return true;
    }
    log("bot=enabled");
    const policy = db
      .query<{ allowed: number; routed: number }, [string]>(`
      WITH chats AS (SELECT scope FROM allowlist WHERE provider='zalo-bot' AND connection=?1)
      SELECT EXISTS(SELECT 1 FROM chats) AS allowed,
             EXISTS(SELECT 1 FROM chats JOIN routes r ON (r.scope='' OR r.scope=chats.scope)
                    WHERE r.provider='zalo-bot' AND r.connection=?1) AS routed
    `)
      .get(bot.connectionId);
    if (!policy) throw Error();
    if (!policy.allowed || !policy.routed) {
      log(!policy.allowed ? "policy=no-approved-chat" : "policy=no-route-for-approved-chats");
      return true;
    }
    log("policy=has-routable-chat");

    // Anchor before announcing readiness. Do not print old jobs (even if they change later).
    const base = db
      .query<{ n: number }, []>("SELECT coalesce(max(rowid),0) AS n FROM bridge_jobs")
      .get();
    if (!base) throw Error();
    const jobs = db.query<
      { n: number; phase: string; outcome: string | null },
      [number, string, number]
    >(`SELECT rowid AS n,phase,outcome FROM bridge_jobs NOT INDEXED
       WHERE rowid>? AND provider='zalo-bot' AND connection=? AND command=0
       ORDER BY rowid LIMIT ?`);
    const observed = new Map<number, { sample: number; state: string }>();
    log("capture=ready");
    for (let i = 0; i < 60; i++) {
      await pause();
      for (const row of jobs.all(base.n, bot.connectionId, maxSamples + 1)) {
        const last = observed.get(row.n);
        if (!last && observed.size === maxSamples) {
          log("capture=sample-limit");
          return true;
        }
        // Both columns are untrusted, including free-form outcome from other/future versions.
        const phase = phases.has(row.phase) ? row.phase : "other";
        const outcome =
          row.outcome === null ? "none" : outcomes.has(row.outcome) ? row.outcome : "other";
        const state = `phase=${phase} outcome=${outcome}`;
        if (last?.state === state) continue;
        const sample = last?.sample ?? observed.size + 1; // local ordinal, never a DB or provider ID
        observed.set(row.n, { sample, state });
        log(`sample=${sample} ${state}`);
      }
    }
    log(observed.size ? "capture=finished" : "capture=no-new-job");
    return true;
  } catch {
    log("capture=unavailable"); // SQLite errors may contain operator paths. Never print them.
    return false;
  } finally {
    db?.close();
  }
}

if (import.meta.main) {
  if (!(await traceBot(process.env.DATA_DIR ?? "data", process.env.ZALO_TRACE_CONNECTION ?? null)))
    process.exitCode = 1;
}
