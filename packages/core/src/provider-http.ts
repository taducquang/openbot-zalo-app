import { createHash, timingSafeEqual } from "node:crypto";

export type Http = (url: string, init: BunFetchRequestInit) => Promise<Response>;

/** Never propagate fetch errors (Bot URLs contain credentials) or upstream descriptions. */
export class ProviderError extends Error {
  constructor(
    readonly reason:
      | "unavailable"
      | "not-allowed"
      | "credentials"
      | "quota"
      | "recipient"
      | "invalid-message",
  ) {
    super(reason);
    this.name = "ProviderError";
  }
}
export function equalSecret(a: string, b: string) {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return !!a && !!b && timingSafeEqual(digest(a), digest(b));
}
export class InputError extends Error {
  constructor(readonly status: number) {
    super("Invalid request");
  }
}
export async function readBytes(source: Request | Response, max: number): Promise<Buffer> {
  const length = source.headers.get("Content-Length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > max)) throw new InputError(413);
  const reader = source.body?.getReader();
  if (!reader) throw new InputError(400);
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel();
        throw new InputError(413);
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts, total);
}
export function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new InputError(400);
  }
}
export async function jsonBody(req: Request, max = 256 * 1024) {
  if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    throw new InputError(415);
  const raw = await readBytes(req, max);
  return { raw, data: parseJson(raw) };
}
export function fresh(timestamp: number) {
  return Number.isSafeInteger(timestamp) && Math.abs(Date.now() - timestamp) <= 300_000;
}
/** The caller constructs the URL from a fixed provider origin, never from event data. */
export async function fetchJson(
  http: Http,
  url: string,
  init: BunFetchRequestInit,
): Promise<unknown> {
  try {
    const res = await http(url, {
      ...init,
      redirect: "error",
      credentials: "omit",
      proxy: false,
      verbose: false,
      signal: init.signal ?? AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ProviderError(res.status === 429 ? "quota" : "unavailable");
    }
    return parseJson(await readBytes(res, 512 * 1024));
  } catch (err) {
    throw err instanceof ProviderError ? err : new ProviderError("unavailable");
  }
}
export function* textChunks(text: string, max = 2000) {
  let chunk = "";
  for (const c of text) {
    if (chunk.length + c.length > max) {
      yield chunk;
      chunk = "";
    }
    chunk += c;
  }
  if (chunk) yield chunk;
}
