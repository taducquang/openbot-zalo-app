import { Diagnostics, diagnosticLevel } from "@openbot-zalo/core";
import { connectionPattern, providers } from "./config";

const usage = `Usage: bun run admin COMMAND [PROVIDER CONNECTION_ID]
  list | agents
  register                            < registration.json
  status | enable | disable | deliveries | held
  credentials | allow | revoke | route | unroute | reconcile   < body.json
  oauth-start zalo-oa ID
Reads API_KEY from the environment. ADMIN_BASE_URL defaults to HTTP loopback.
Use the separate personal/cli/pair.ts helper for a private QR PNG.`;
const ops = {
  status: ["GET", ""],
  enable: ["POST", "/enable"],
  disable: ["POST", "/disable"],
  credentials: ["PUT", "/credentials"],
  allow: ["PUT", "/allowlist"],
  revoke: ["DELETE", "/allowlist"],
  route: ["PUT", "/route"],
  unroute: ["DELETE", "/route"],
  deliveries: ["GET", "/deliveries"],
  held: ["GET", "/held"],
  reconcile: ["POST", "/held"],
} as const;
const diagnostics = new Diagnostics(diagnosticLevel(process.env.ZALO_LOG_LEVEL), console.error);
async function main() {
  const [cmd, p, id, ...rest] = Bun.argv.slice(2);
  if (!cmd || cmd === "--help") {
    console.info(usage);
    return;
  }
  const base = new URL(
    process.env.ADMIN_BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`,
  );
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/" ||
    !(
      base.protocol === "https:" ||
      (base.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(base.hostname))
    )
  )
    throw Error();
  const key = process.env.API_KEY;
  if (!key) throw Error();
  let method: string, path: string;
  if (cmd === "register" || cmd === "agents" || cmd === "list") {
    if (p || id || rest.length) throw Error();
    method = cmd === "register" ? "POST" : "GET";
    path = cmd === "agents" ? "/admin/agents" : "/admin/connections";
  } else {
    if (rest.length || !id || !connectionPattern.test(id) || !providers.some((x) => x === p))
      throw Error();
    if (cmd === "oauth-start" && p === "zalo-oa") {
      method = "POST";
      path = `/oauth/zalo-oa/${id}/start`;
    } else {
      if (!Object.hasOwn(ops, cmd)) throw Error();
      const [v, s] = ops[cmd as keyof typeof ops];
      method = v;
      path = `/admin/connections/${p}/${id}${s}`;
    }
  }
  const input =
    cmd === "register" || method === "PUT" || method === "DELETE" || cmd === "reconcile";
  const res = await fetch(new URL(path, base), {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(input && { "Content-Type": "application/json" }),
    },
    ...(input && { body: await Bun.stdin.text() }),
    redirect: "error",
    verbose: false,
    proxy: false,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    diagnostics.record("client.admin", "rejected", { status: res.status });
    console.error(`Admin request rejected (HTTP ${res.status}).`);
    process.exitCode = 1;
    return;
  }
  if (res.status !== 204) console.info(JSON.stringify(await res.json(), null, 2));
}
if (import.meta.main)
  main().catch((error) => {
    diagnostics.record("client.admin", "failed", { error });
    console.error("Admin command failed. Check --help, API_KEY, endpoint and input.");
    process.exitCode = 1;
  });
