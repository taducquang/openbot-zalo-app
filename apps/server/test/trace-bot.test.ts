import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bridge, type Connection, OpenBotAutomationClient, Store } from "@openbot-zalo/core";
import { mockOpenBot } from "../../../packages/core/test/mock-openbot";
import { traceBot } from "../src/trace-bot";

const marker = "private-canary";
const bot = { provider: "zalo-bot", connectionId: `${marker}-bot` } as const;
const chat = { kind: "dm", id: `${marker}-person` } as const;
const route = { mode: "direct", agentId: "ada" } as const;
let dir: string, store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), `${marker}-`));
  store = Store.open(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
function setup() {
  store.register(bot);
  store.setEnabled(bot, true);
  store.allow(bot, chat);
  store.setRoute(bot, route);
}
async function capture(
  onPoll: (n: number) => void | Promise<void> = () => {},
  selector: string | null = null,
) {
  const lines: string[] = [];
  let polls = 0;
  expect(
    await traceBot(
      dir,
      selector,
      (s) => lines.push(s),
      async () => {
        await onPoll(++polls);
      },
    ),
  ).toBe(true);
  expect(lines.join("\n")).not.toContain(marker);
  return { lines, polls };
}
function insertJob(c: Connection, key: string, command = 0, outcome = "sent") {
  store.db
    .query(`INSERT INTO bridge_jobs(key,provider,connection,scope,author,agent,mode,command,phase,outcome)
    VALUES(?,?,?,'','private-canary-author','private-canary-agent','direct',?,'done',?)`)
    .run(key, c.provider, c.connectionId, command, outcome);
}

test("reports missing, ambiguous and disabled bots without disclosing IDs or choosing one", async () => {
  store.register({ ...bot, provider: "zalo-oa" });
  expect((await capture()).lines).toEqual(["zalo-trace bot=not-registered"]);
  store.register(bot);
  expect((await capture()).lines).toEqual(["zalo-trace bot=disabled"]);
  const other = { ...bot, connectionId: `${marker}-other` };
  store.register(other);
  store.setEnabled(other, true);
  expect((await capture()).lines).toEqual(["zalo-trace bot=select-locally"]);
  expect((await capture(undefined, bot.connectionId)).lines).toEqual(["zalo-trace bot=disabled"]);
  expect((await capture(undefined, "x' OR 1=1 --")).lines).toEqual([
    "zalo-trace bot=not-registered",
  ]);
  expect(store.registered(bot)?.enabled).toBe(0);
});

test("checks policy for the selected provider, connection and matching chat scope", async () => {
  setup();
  store.revoke(bot, chat);
  store.removeRoute(bot);
  expect((await capture()).lines.at(-1)).toBe("zalo-trace policy=no-approved-chat");
  store.allow(bot, chat);
  store.setRoute({ ...bot, provider: "zalo-oa" }, route);
  store.setRoute({ ...bot, connectionId: "other" }, route);
  store.setRoute(bot, route, { kind: "group", id: chat.id });
  expect((await capture()).lines.at(-1)).toBe("zalo-trace policy=no-route-for-approved-chats");
  store.setRoute(bot, route, chat);
  expect((await capture()).lines.at(-1)).toBe("zalo-trace capture=no-new-job");
});

test("observes real inbox, enqueue and reply transitions without content or historical jobs", async () => {
  setup();
  const host = await mockOpenBot(dir);
  try {
    const replies: string[] = [];
    const bridge = new Bridge(store, new OpenBotAutomationClient(dir), async (_c, _chat, text) => {
      replies.push(text);
    });
    insertJob(bot, "old");
    const { lines, polls } = await capture(async (n) => {
      if (n === 1) {
        store.db.query("UPDATE bridge_jobs SET outcome='unbound' WHERE key='old'").run();
        await bridge.receive({
          ...bot,
          chat,
          authorId: chat.id,
          platformMessageId: `${marker}-message-id`,
          text: `${marker}-body\nSQLITE_ERROR: https://private.invalid/?token=secret`,
          selfAuthored: false,
        });
      }
      if (n >= 2 && n <= 5) await bridge.tick();
    });
    expect(lines).toEqual([
      "zalo-trace bot=enabled",
      "zalo-trace policy=has-routable-chat",
      "zalo-trace capture=ready",
      "zalo-trace sample=1 phase=waiting outcome=none",
      "zalo-trace sample=1 phase=poll outcome=none",
      "zalo-trace sample=1 phase=done outcome=sent",
      "zalo-trace capture=finished",
    ]);
    expect(replies).toEqual(["done"]);
    expect(polls).toBe(60);
  } finally {
    await host.server.stop(true);
  }
});

test("skips other accounts and commands; only allowlisted outcomes escape; sampling is bounded", async () => {
  setup();
  insertJob(bot, "old");
  const { lines, polls } = await capture((n) => {
    if (n === 1) {
      insertJob({ ...bot, provider: "zalo-oa" }, "oa");
      insertJob({ ...bot, connectionId: "other" }, "other-bot");
      insertJob(bot, "command", 1);
      insertJob(bot, "new", 0, `https://${marker}/?token=private\nraw-error`);
    } else if (n === 4) {
      for (let i = 0; i < 8; i++) insertJob(bot, `too-many-${i}`, 0, "outbound-claimed");
    }
  });
  expect(lines.filter((s) => s.includes("sample=1 "))).toEqual([
    "zalo-trace sample=1 phase=done outcome=other",
  ]);
  expect(lines.filter((s) => s.includes("outcome=outbound-claimed"))).toHaveLength(7);
  expect(lines.at(-1)).toBe("zalo-trace capture=sample-limit");
  expect(polls).toBe(4);
});

test("standalone stdin invocation needs no key, does not create a missing DB or leak its path", () => {
  const script = readFileSync(new URL("../src/trace-bot.ts", import.meta.url), "utf8");
  const path = join(dir, marker);
  const run = (dataDir: string) =>
    spawnSync(process.execPath, ["-"], {
      cwd: dir,
      input: script,
      encoding: "utf8",
      env: { DATA_DIR: dataDir },
    });
  const missing = run(path);
  expect(missing.status).toBe(1);
  expect(missing.stdout.trim()).toBe("zalo-trace capture=unavailable");
  expect(missing.stderr).toBe("");
  expect(existsSync(join(path, "openbot-zalo.db"))).toBe(false);
  const empty = run(dir);
  expect(empty.status).toBe(0);
  expect(empty.stdout.trim()).toBe("zalo-trace bot=not-registered");
  expect(empty.stderr).toBe("");
});
