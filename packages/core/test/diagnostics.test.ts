import { expect, test } from "bun:test";
import {
  BridgeError,
  Diagnostics,
  diagnosticLevel,
  InputError,
  ProviderError,
  Store,
  Vault,
} from "../src";

const secret = "PRIVATE-canary-http://somewhere.invalid/?token=example\nforged";
test("structured logs have a closed vocabulary, default to info, and never print raw errors", () => {
  const lines: string[] = [];
  expect(diagnosticLevel()).toBe("info");
  for (const invalid of [secret, "__proto__", "toString"])
    expect(diagnosticLevel(invalid)).toBe("info");
  expect(diagnosticLevel("debug")).toBe("debug");
  const d = new Diagnostics(
    undefined,
    (s) => lines.push(s),
    () => 0,
  );
  d.record("provider.send", "sent");
  d.record("service.listen", "started");
  d.record("service.tick", "failed", { error: new Error(secret) });
  d.record("automation.delivery", "failed", { error: new BridgeError("automation", secret, 404) });
  d.record("provider.send", "unconfirmed", { error: new ProviderError("quota") });
  d.record("http.mcp", "rejected", { error: new InputError(401) });
  d.record("storage.open", "failed", {
    error: Object.assign(Error(secret), { code: "SQLITE_BUSY" }),
  });
  d.record("http.unknown", "rejected", {
    ...{ body: secret },
    reason: secret,
    status: NaN,
    provider: secret as never,
    method: secret,
  });
  d.record(secret as never, "failed");
  d.record("service.stop", secret as never);
  expect(lines).toHaveLength(7);
  expect(lines.join("")).not.toContain("canary");
  expect(lines.every((l) => !l.includes("\n"))).toBe(true);
  const records = lines.map((l) => JSON.parse(l));
  expect(records[0]).toEqual({
    source: "openbot-zalo",
    time: "1970-01-01T00:00:00.000Z",
    level: "info",
    event: "service.listen",
    outcome: "started",
  });
  expect(records.slice(1).map((r) => r.reason)).toEqual([
    "unexpected",
    "automation",
    "quota",
    "input",
    "storage-busy",
    "other",
  ]);
  expect(records[2].status).toBe(404);
  expect(records[4].status).toBe(401);
  for (const k of ["provider", "status", "method", "body"])
    expect(records.at(-1)).not.toHaveProperty(k);
});
test("rate limiting is per event/level/provider/reason, not per private identifier", () => {
  let t = 0;
  const lines: string[] = [];
  const d = new Diagnostics(
    "info",
    (l) => lines.push(l),
    () => t,
  );
  for (let i = 0; i < 29; i++)
    d.request(() => d.record("http.webhook", "rejected", { status: 403, provider: "zalo-bot" }));
  d.record("http.webhook", "failed", { provider: "zalo-bot" });
  expect(lines).toHaveLength(21);
  t = 10_000;
  d.record("http.webhook", "rejected", { status: 403, provider: "zalo-bot" });
  expect(JSON.parse(lines.at(-1) ?? "")).toMatchObject({ suppressed: 9 });
});
test("request contexts are concurrent-safe; job aliases rotate and background tasks detach", async () => {
  const lines: string[] = [];
  const d = new Diagnostics("debug", (l) => lines.push(l));
  const gate = Promise.withResolvers<void>();
  const one = d.request(async () => {
    d.record("http.webhook", "ok");
    await gate.promise;
    d.job("zalo-personal", secret, () => d.record("bridge.intake", "queued"));
  });
  await d.request(async () => {
    await Bun.sleep(1);
    d.record("http.mcp", "ok");
    gate.resolve();
  });
  await one;
  d.job("zalo-personal", secret, () => d.record("provider.send", "sent"));
  d.request(() => d.detached(() => d.record("personal.login", "retrying")));
  const restarted = new Diagnostics("debug", (l) => lines.push(l));
  restarted.job("zalo-personal", secret, () => restarted.record("bridge.poll", "ok"));
  const [a, b, inbox, worker, detached, after] = lines.map((s) => JSON.parse(s));
  expect(a.request).toMatch(/^[a-f0-9-]{36}$/);
  expect(a.request).not.toBe(b.request);
  expect(inbox.request).toBe(a.request);
  expect(worker.job).toBe(inbox.job);
  expect(worker.provider).toBe("zalo-personal");
  expect(worker.request).toBeUndefined();
  expect(detached.request).toBeUndefined();
  expect(after.job).not.toBe(inbox.job);
  expect(lines.join("")).not.toContain("canary");
});
test("logging off and failing sinks leave action success, failure, and number of attempts unchanged", async () => {
  const silentLines: string[] = [];
  const off = new Diagnostics("off", (l) => silentLines.push(l));
  off.request(() => off.record("http.unknown", "failed"));
  expect(silentLines).toEqual([]);
  const broken = new Diagnostics("debug", () => {
    throw new Error(secret);
  });
  let sends = 0;
  const failure = new Error(secret);
  expect(await broken.observe("storage.open", async () => 42)).toBe(42);
  await expect(
    broken.observe("provider.send", async () => {
      sends++;
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(sends).toBe(1);
});

test("vault authentication failures remain diagnosable without exposing credential labels or IDs", () => {
  const store = new Store(":memory:");
  const lines: string[] = [];
  try {
    const c = { provider: "zalo-bot", connectionId: secret } as const;
    new Vault(store, "00".repeat(32)).put(c, secret, secret);
    expect(
      () => new Vault(store, "11".repeat(32), new Diagnostics("info", (s) => lines.push(s))),
    ).toThrow("authentication");
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({
      event: "storage.secret-read",
      provider: "zalo-bot",
      reason: "vault",
    });
    expect(lines.join("")).not.toContain("canary");
  } finally {
    store.close();
  }
});
