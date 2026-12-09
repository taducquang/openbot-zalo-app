import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type DiagnosticLevel, diagnosticLevel, type Provider } from "@openbot-zalo/core";

export const providers = ["zalo-bot", "zalo-oa", "zalo-personal"] as const;
export const connectionPattern = /^[a-zA-Z0-9_-]{1,64}$/;
export interface Config {
  logLevel?: DiagnosticLevel;
  host: string;
  port: number;
  dataDir: string;
  mediaDir: string;
  automationDir: string;
  publicBaseUrl: string;
  apiKey: string;
  mcpKeys: Partial<Record<Provider, string>>;
  encryptionKey: string;
}
export function configFrom(env: Record<string, string | undefined>): Config {
  const host = env.HOST ?? "127.0.0.1",
    port = Number(env.PORT ?? 3000),
    dataDir = resolve(env.DATA_DIR ?? "data");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid PORT");
  const key = env.ENCRYPTION_KEY;
  if (!key || !/^[a-f\d]{64}$/i.test(key))
    throw Error("ENCRYPTION_KEY must be 64 hexadecimal characters");
  const admin = env.API_KEY;
  const keys = new Set([key]); // do not reuse an API credential as the vault key
  function accept(value: string | undefined, name: string): string {
    if (!value || !/^[!-~]{32,256}$/.test(value) || keys.has(value))
      throw Error(`Set a distinct random ${name} (32-256 printable non-space characters)`);
    keys.add(value);
    return value;
  }
  const apiKey = accept(admin, "API_KEY"),
    mcpKeys: Config["mcpKeys"] = {};
  for (const p of providers) {
    const name = `MCP_${p.replace("-", "_").toUpperCase()}_KEY`,
      value = env[name];
    if (value !== undefined) mcpKeys[p] = accept(value, name);
  }
  const url = new URL(env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${port}`);
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw Error(
      "PUBLIC_BASE_URL must be an HTTPS origin (HTTP loopback allowed for local development)",
    );
  return {
    logLevel: diagnosticLevel(env.ZALO_LOG_LEVEL),
    host,
    port,
    dataDir,
    mediaDir: resolve(env.MEDIA_STAGING_DIR ?? join(dataDir, "media")),
    automationDir: env.OPENBOT_AUTOMATION_DIR ?? join(homedir(), ".config/OpenBot/automation"),
    publicBaseUrl: url.origin,
    apiKey,
    mcpKeys,
    encryptionKey: key,
  };
}
