import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { lstat, mkdir, open, opendir, readFile, realpath, unlink } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join, resolve } from "node:path";
import { noDiagnostics } from "./diagnostics";
import type { InboundMessage } from "./types";

const MiB = 1024 * 1024;
const MAX_FILE = 8 * MiB;
const MAX_STORE = 128 * MiB;
const MAX_FILES = 256;
const MAX_PER_EVENT = 4;
const TTL = 24 * 60 * 60 * 1000;
const ownedName = /^zalo-[a-f0-9]{32}\.bin$/;
const busy = new Set<string>();

// https://bot.zapps.me/docs/webhook/ documents photo_url/file_url, but the
// sample uses example.com, not a trust policy. The installed zca-js uses
// normalUrl/hdUrl/fileUrl; OpenClaw extensions/zalouser/src/monitor.media.test.ts
// exercises file-stal-1.dlfl.vn for share.file. These are exact DNS-checked names,
// NOT an assertion that all three providers use them for every attachment.
// Extend only after reviewing real provider formats; never trust *.zdn.vn.
const hosts = new Set([
  "file-stal-1.dlfl.vn",
  "f10-zpcloud.zdn.vn",
  "f11-zpcloud.zdn.vn",
  "f12-zpcloud.zdn.vn",
  "zpsocial-f49-org.zadn.vn",
  "t.f3.photo.zdn.vn",
]);

function trustedURL(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 8192 || /[^!-~]|[\\#]/.test(raw)) return;
  // Match the literal authority before WHATWG normalization of userinfo,
  // percent escapes, whitespace, default ports, and lookalike hostnames.
  const host = /^https:\/\/([a-z0-9.-]+)(?::443)?\//.exec(raw)?.[1];
  if (host && hosts.has(host)) return new URL(raw);
}

export const isTrustedMediaUrl = (raw: string) => !!trustedURL(raw);

function publicIPv4(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b, c] = ip.split(".").map(Number) as [number, number, number, number];
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113) ||
    ip === "168.63.129.16"
  );
}

async function resolve4(host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await resolver.resolve4(host);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

interface MediaIO {
  resolve4: typeof resolve4;
  request(url: URL, init: BunFetchRequestInit): Promise<Response>;
  deadline(): AbortSignal;
}
const network: MediaIO = {
  resolve4,
  request: (url, init) => fetch(url, init),
  deadline: () => AbortSignal.timeout(12_000),
};

// The directory is dedicated to this stager, not a general-purpose tmpdir.
// Fail closed rather than unlink strangers, traverse symlinks, or tighten
// the permissions of an unrelated, incorrectly configured directory.
async function capacity(dir: string, signal: AbortSignal) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    (await realpath(dir)) !== dir
  )
    return 0;
  let bytes = 0;
  let count = 0;
  let scanned = 0;
  const cutoff = Date.now() - TTL;
  for await (const entry of await opendir(dir)) {
    signal.throwIfAborted();
    if (++scanned > MAX_FILES || !entry.isFile() || !ownedName.test(entry.name)) return 0;
    const path = join(dir, entry.name);
    const file = await lstat(path);
    if (!file.isFile() || file.nlink !== 1) return 0;
    if (file.mtimeMs <= cutoff) await unlink(path);
    else {
      bytes += file.size;
      count++;
    }
  }
  return count < MAX_FILES ? Math.min(MAX_FILE, MAX_STORE - bytes) : 0;
}

async function download(dir: string, url: URL, limit: number, deadline: AbortSignal, io: MediaIO) {
  deadline.throwIfAborted();
  const addresses = await io.resolve4(url.hostname, deadline);
  const ip = addresses[0];
  if (!ip || !addresses.every(publicIPv4)) return;
  deadline.throwIfAborted();
  const target = new URL(url);
  target.hostname = ip; // Never resolve the CDN name a second time at connect time.
  const controller = new AbortController();
  const signal = AbortSignal.any([deadline, controller.signal]);
  try {
    const response = await io.request(target, {
      headers: { Host: url.hostname, "Accept-Encoding": "identity" },
      tls: { serverName: url.hostname, rejectUnauthorized: true },
      redirect: "manual",
      verbose: false,
      proxy: false,
      keepalive: false,
      decompress: false,
      credentials: "omit",
      signal,
    });
    const encoding = response.headers.get("content-encoding");
    const length = response.headers.get("content-length");
    if (
      response.status !== 200 ||
      !response.body ||
      (encoding && encoding !== "identity") ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
    )
      return;
    const path = join(dir, `zalo-${randomBytes(16).toString("hex")}.bin`);
    const file = await open(path, "wx", 0o600);
    let complete = false;
    try {
      let bytes = 0;
      try {
        for await (const chunk of response.body) {
          signal.throwIfAborted();
          bytes += chunk.byteLength;
          if (bytes > limit) return;
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
      signal.throwIfAborted();
      if (bytes === 0 || (length !== null && bytes !== Number(length))) return;
      complete = true;
      return path;
    } finally {
      if (!complete) await unlink(path);
    }
  } finally {
    controller.abort(); // Also release rejected headers-only and redirect responses.
  }
}

/**
 * Invoke only AFTER provider authentication and the caller's chat/route/loop
 * checks. This is not an authorizer. Pass normalized events only: text/quote
 * are user text, not raw webhook JSON. Remote paths, names and media metadata
 * never become envelope fields. A failed attachment does not fail delivery.
 *
 * Use one service process per dedicated, private POSIX directory on local disk,
 * with trusted parent directories. At the same absolute path, mount read-only
 * for an OpenBot reader with matching uid. Never execute/trust the contents.
 * At most one event writes at a time per directory: competing events keep text
 * only, rather than waiting in an unbounded queue. Quotas are logical bytes /
 * file count, not filesystem block quotas. Full stores refuse new attachments.
 * A sweep before staging expires files (including crash leftovers) after 24h;
 * this is a cache, not a delivery lease. If idle, data remains until the next
 * sweep. Purge while stopped for a hard deletion deadline. No IPv6, redirects,
 * proxies or authenticated downloads. Enforce egress ACLs in networks routing
 * globally numbered IPs internally. Slow/stalled local filesystems are outside
 * the network deadline. Optional IO is for trusted offline tests only.
 */
export function createMediaStager(
  dir: string,
  io: MediaIO = network,
  diagnostics = noDiagnostics,
): (e: InboundMessage) => Promise<InboundMessage> {
  const root = resolve(dir);
  return async (e) => {
    const { media } = e;
    // Project the normalized event instead of forwarding arbitrary SDK extras.
    const message: InboundMessage = {
      provider: e.provider,
      connectionId: e.connectionId,
      platformMessageId: e.platformMessageId,
      chat: { kind: e.chat.kind, id: e.chat.id },
      authorId: e.authorId,
      text: e.text,
      selfAuthored: e.selfAuthored,
      ...(e.authorName !== undefined && { authorName: e.authorName }),
      ...(e.quote !== undefined && { quote: e.quote }),
      ...(e.mentioned !== undefined && { mentioned: e.mentioned }),
      ...(e.replyToBot !== undefined && { replyToBot: e.replyToBot }),
    };
    if (e.selfAuthored || !Array.isArray(media) || !media.length) return message;
    const fields = { provider: e.provider };
    if (busy.has(root)) {
      diagnostics.record("media.stage", "degraded", { ...fields, reason: "busy" });
      return message;
    }
    busy.add(root);
    const paths: string[] = [];
    try {
      const signal = io.deadline();
      for (const item of media.slice(0, MAX_PER_EVENT)) {
        if (signal.aborted) break;
        try {
          if (item?.kind !== "image" && item?.kind !== "file") continue;
          const url = trustedURL(item.url);
          if (!url) {
            diagnostics.record("media.stage", "skipped", { ...fields, reason: "untrusted" });
            continue;
          }
          const limit = await capacity(root, signal);
          if (limit <= 0) {
            diagnostics.record("media.stage", "degraded", { ...fields, reason: "capacity" });
            break;
          }
          const path = await download(root, url, limit, signal, io);
          if (path) {
            paths.push(path);
            diagnostics.record("media.stage", "ok", fields);
          } else diagnostics.record("media.stage", "degraded", { ...fields, reason: "download" });
        } catch (error) {
          diagnostics.record("media.stage", "degraded", { ...fields, error });
        }
      }
    } finally {
      busy.delete(root);
    }
    return paths.length ? { ...message, attachments: paths } : message;
  };
}

/** For an authorized outbound SDK upload only. Same pinned DNS, deadline, size, directory and
 * single-writer rules as the inbound stager. Neither a local path nor a redirect is accepted. */
export function createUploadReader(dir: string, io: MediaIO = network) {
  const root = resolve(dir);
  return async (raw: string): Promise<Buffer> => {
    const url = trustedURL(raw);
    if (!url || busy.has(root)) throw Error("Media unavailable");
    busy.add(root);
    try {
      const signal = io.deadline(),
        limit = await capacity(root, signal);
      const path = limit > 0 ? await download(root, url, limit, signal, io) : undefined;
      if (!path) throw Error("Media unavailable");
      try {
        return await readFile(path);
      } finally {
        await unlink(path);
      }
    } catch {
      throw Error("Media unavailable");
    } finally {
      busy.delete(root);
    }
  };
}
