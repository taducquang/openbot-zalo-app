import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Diagnostics } from "../src/diagnostics";
import { createMediaStager, createUploadReader } from "../src/media";
import type { InboundMessage } from "../src/types";

const host = "f10-zpcloud.zdn.vn";
const url = `https://${host}/asset/photo?signature=test-only`;
const addr = "8.8.8.8";
const event: InboundMessage = {
  provider: "zalo-oa",
  connectionId: "one",
  platformMessageId: "id",
  chat: { kind: "dm", id: "u" },
  authorId: "u",
  selfAuthored: false,
  text: "A caption",
  attachments: ["/untrusted"],
  media: [{ kind: "image", url, name: "../../../surprise.sh" }],
};
const { media: _media, attachments: _paths, ...textOnly } = event;
let temp: string, dir: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "media-test-"));
  dir = join(temp, "staging");
});
afterEach(async () => {
  await rm(temp, { force: true, recursive: true });
});
function network() {
  return {
    resolve4: mock(async (_host: string, _signal: AbortSignal): Promise<string[]> => [addr]),
    request: mock(
      async (_url: URL, _init: BunFetchRequestInit): Promise<Response> =>
        new Response("picture bytes"),
    ),
    deadline: () => AbortSignal.timeout(2000),
  };
}
function withURLs(...urls: string[]): InboundMessage {
  return { ...event, media: urls.map((url) => ({ kind: "file", url })) };
}

test("pins a single public address, preserves signed request, returns only a private random path", async () => {
  const io = network();
  const incoming = { ...event, rawProviderPayload: { photo_url: url, bytes: new Uint8Array([1]) } };
  const result = await createMediaStager(dir, io)(incoming);
  const path = result.attachments?.[0];
  if (!path) throw new Error("expected staged file");
  expect(result).toEqual({ ...textOnly, attachments: [path] });
  expect(dirname(path)).toBe(dir);
  expect(basename(path)).toMatch(/^zalo-[0-9a-f]{32}\.bin$/);
  expect(await readFile(path, "utf8")).toBe("picture bytes");
  expect((await lstat(path)).mode & 0o777).toBe(0o600);
  expect((await lstat(dir)).mode & 0o777).toBe(0o700);
  expect(io.resolve4.mock.calls[0]?.[0]).toBe(host);
  expect(io.resolve4).toHaveBeenCalledTimes(1);
  const [target, init] = io.request.mock.calls[0] ?? [];
  expect(target?.href).toBe(`https://${addr}/asset/photo?signature=test-only`);
  expect(init).toMatchObject({
    proxy: false,
    redirect: "manual",
    keepalive: false,
    credentials: "omit",
    decompress: false,
    tls: { serverName: host, rejectUnauthorized: true },
    headers: { Host: host, "Accept-Encoding": "identity" },
  });
  expect(event.attachments).toEqual(["/untrusted"]);
});

test("rejects local paths, invalid authorities, lookalikes and non-media Zalo hosts before DNS or disk", async () => {
  const io = network();
  const stage = createMediaStager(dir, io);
  const rejected = [
    "/etc/passwd",
    "file:///x",
    "data:image/jpeg,aaa",
    `http://${host}/x`,
    `https://${host}:444/x`,
    `https://${host}.evil.test/x`,
    `https://evil@${host}/x`,
    `https://${host}@evil.test/x`,
    `https://${host}./x`,
    `https://${host}\\@evil.test/x`,
    "https://127.0.0.1/x",
    "https://openapi.zalo.me/x",
    "https://other.zdn.vn/x",
    `https://${host}/x#fragment`,
  ];
  for (const value of rejected) expect(await stage(withURLs(value))).toEqual(textOnly);
  expect(await stage({ ...event, selfAuthored: true })).toEqual({
    ...textOnly,
    selfAuthored: true,
  });
  expect(await stage({ ...textOnly, attachments: ["/forged"] })).toEqual(textOnly);
  expect(io.resolve4).not.toHaveBeenCalled();
  expect(io.request).not.toHaveBeenCalled();
  expect(await readdir(temp)).toEqual([]);
});

test("private, special, mixed or non-IPv4 answers never reach the transport", async () => {
  const io = network();
  const stage = createMediaStager(dir, io);
  for (const candidate of [
    "0.1.2.3",
    "127.0.0.1",
    "10.0.0.1",
    "100.64.7.8",
    "169.254.169.254",
    "172.31.255.255",
    "192.168.1.1",
    "198.18.1.1",
    "224.0.0.1",
    "255.255.255.255",
    "::ffff:7f00:1",
    "1.2.3",
  ]) {
    io.resolve4.mockResolvedValueOnce([addr, candidate]);
    expect(await stage(event)).toEqual(textOnly);
  }
  expect(io.request).not.toHaveBeenCalled();
});

test("never follows even same-CDN redirects and skips failed responses without exposing URLs", async () => {
  const io = network();
  const stage = createMediaStager(dir, io);
  for (const destination of ["https://169.254.169.254/", url]) {
    io.request.mockResolvedValueOnce(Response.redirect(destination));
    expect(await stage(event)).toEqual(textOnly);
  }
  io.request.mockRejectedValueOnce(new Error(url));
  io.request.mockResolvedValueOnce(new Response("no", { status: 403 }));
  io.request.mockResolvedValueOnce(
    new Response("encoded", { headers: { "content-encoding": "gzip" } }),
  );
  const result = await stage(withURLs(url, url, url, url, url));
  expect(io.request).toHaveBeenCalledTimes(6); // two redirect responses plus first four entries
  expect(result.attachments).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain("signature");
  expect(await readdir(dir)).toHaveLength(1);
});

test("enforces streamed and declared sizes and removes partial or truncated files", async () => {
  const io = network();
  const stage = createMediaStager(dir, io);
  const chunk = new Uint8Array(1024 * 1024);
  let remaining = 9;
  const stream = new ReadableStream({
    pull(controller) {
      if (remaining-- > 0) controller.enqueue(chunk);
      else controller.close();
    },
  });
  for (const response of [
    new Response(stream),
    new Response("tiny", { headers: { "content-length": "99999999" } }),
    new Response("tiny", { headers: { "content-length": "999" } }),
    new Response(""),
  ]) {
    io.request.mockResolvedValueOnce(response);
    expect(await stage(event)).toEqual(textOnly);
    expect(await readdir(dir)).toEqual([]);
  }
});

test("one event deadline aborts a stalled body and releases the writable slot", async () => {
  const io = network();
  const clock = new AbortController();
  io.deadline = () => clock.signal;
  let started!: () => void;
  const streaming = new Promise<void>((done) => {
    started = done;
  });
  io.request.mockImplementationOnce(
    async (_url, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1]));
            started();
            init.signal?.addEventListener("abort", () => controller.error(new Error("timeout")), {
              once: true,
            });
          },
        }),
      ),
  );
  const stage = createMediaStager(dir, io);
  const pending = stage(withURLs(url, url));
  await streaming;
  expect(await createMediaStager(dir, io)(event)).toEqual(textOnly); // no unbounded waiters
  clock.abort();
  expect(await pending).toEqual(textOnly);
  expect(io.request).toHaveBeenCalledTimes(1);
  expect(await readdir(dir)).toEqual([]);
  io.deadline = () => AbortSignal.timeout(2000);
  expect((await stage(event)).attachments).toHaveLength(1);
});

test("charges previous runs and streaming bytes against total quota, reclaims expired files", async () => {
  const io = network();
  const stage = createMediaStager(dir, io);
  await mkdir(dir, { mode: 0o700 });
  const old = join(dir, `zalo-${"1".repeat(32)}.bin`);
  await writeFile(old, "");
  await truncate(old, 128 * 1024 * 1024 - 4); // sparse logical size
  expect(await stage(event)).toEqual(textOnly);
  expect(await readdir(dir)).toEqual([basename(old)]);
  await truncate(old, 128 * 1024 * 1024);
  expect(await stage(event)).toEqual(textOnly);
  expect(io.request).toHaveBeenCalledTimes(1);
  await utimes(old, new Date(0), new Date(0));
  const renewed = await createMediaStager(dir, io)(event);
  expect(renewed.attachments).toHaveLength(1);
  expect(await readdir(dir)).not.toContain(basename(old));
});

test("refuses a shared directory or symlink without touching foreign files", async () => {
  const io = network();
  const stage = createMediaStager(dir, io);
  const foreign = join(temp, "foreign");
  await writeFile(foreign, "keep");
  await symlink(temp, dir);
  expect(await stage(event)).toEqual(textOnly);
  await rm(dir);
  await mkdir(dir, { mode: 0o700 });
  await chmod(dir, 0o755);
  expect(await stage(event)).toEqual(textOnly);
  await chmod(dir, 0o700);
  await symlink(foreign, join(dir, `zalo-${"a".repeat(32)}.bin`));
  expect(await stage(event)).toEqual(textOnly);
  expect(await readFile(foreign, "utf8")).toBe("keep");
  expect(io.request).not.toHaveBeenCalled();
});

test("documented personal file host is exact; foreign sibling hosts stay untrusted", async () => {
  const io = network();
  const result = await createMediaStager(
    dir,
    io,
  )(withURLs("https://other.dlfl.vn/opaque", "https://file-stal-1.dlfl.vn/opaque"));
  expect(result.attachments).toHaveLength(1);
  expect(io.request).toHaveBeenCalledTimes(1);
  expect(io.resolve4.mock.calls[0]?.[0]).toBe("file-stal-1.dlfl.vn");
});

test("file-count quota holds even for many tiny files left by a previous run", async () => {
  const io = network();
  await mkdir(dir, { mode: 0o700 });
  for (let i = 0; i < 256; i++)
    await writeFile(join(dir, `zalo-${i.toString(16).padStart(32, "0")}.bin`), "x", {
      mode: 0o600,
    });
  expect(await createMediaStager(dir, io)(event)).toEqual(textOnly);
  expect(io.resolve4).not.toHaveBeenCalled();
  expect(await readdir(dir)).toHaveLength(256);
});

test("SDK upload reader never accepts paths and removes the private staging file after reading", async () => {
  const io = network(),
    read = createUploadReader(dir, io);
  await expect(read("/tmp/not-a-media-url")).rejects.toThrow("unavailable");
  expect(io.request).not.toHaveBeenCalled();
  expect((await read(url)).toString()).toBe("picture bytes");
  expect(await readdir(dir)).toEqual([]);
});

test("media logging reports a policy drop, without disclosing the signed URL or chat", async () => {
  const lines: string[] = [];
  const stage = createMediaStager(dir, undefined, new Diagnostics("debug", (s) => lines.push(s)));
  const result = await stage({
    ...event,
    media: [{ kind: "image", url: "https://private-canary.invalid/file?token=private-canary" }],
  });
  expect(result.attachments).toBeUndefined();
  expect(lines.map((s) => JSON.parse(s))).toContainEqual(
    expect.objectContaining({
      event: "media.stage",
      provider: "zalo-oa",
      outcome: "skipped",
      reason: "untrusted",
    }),
  );
  expect(lines.join("")).not.toContain("private-canary");
});
