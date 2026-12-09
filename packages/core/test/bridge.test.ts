import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BridgeError,
  type Chat,
  type Connection,
  Diagnostics,
  type InboundMessage,
  OpenBotAutomationClient,
  Store,
} from "../src";
import { Bridge } from "../src/bridge";

const alice: InboundMessage = {
  provider: "zalo-bot",
  connectionId: "bot",
  chat: { kind: "dm", id: "alice" },
  authorId: "alice",
  selfAuthored: false,
  platformMessageId: "1",
  text: "hello",
};
const group: InboundMessage = {
  ...alice,
  chat: { kind: "group", id: "team" },
  mentioned: true,
  platformMessageId: "2",
};
const changed = (e: InboundMessage, patch: Partial<InboundMessage>): InboundMessage => ({
  ...e,
  ...patch,
});
const route = { mode: "direct", agentId: "ada" } as const;
const approver = {
  requestId: "opaque",
  agentId: "ada",
  turnId: "turn-1",
  kind: "tool",
  command: "example",
  cwd: "/work",
  reason: "explanation",
  grantRoot: null,
  permissions: {},
};
const question = {
  requestId: "q",
  requiresOpenBot: false,
  turnId: "turn-1",
  questions: [{ id: "build", question: "Which build?", options: [{ label: "Debug" }] }],
};
class Host extends OpenBotAutomationClient {
  receipt = new Map<string, string>();
  enqueue = mock(async (_agent: string, _body: string, key: string) => {
    const id = this.receipt.get(key) ?? String(this.receipt.size + 1);
    this.receipt.set(key, id);
    return id;
  });
  status: "running" | "completed" | "failed" = "running";
  delivery = mock(async (_agent: string, id: string) => ({
    id,
    status: this.status,
    turnId: `turn-${id}`,
    answer: this.status === "completed" ? `answer-${id}` : null,
    error: null,
  }));
  cards: Awaited<ReturnType<OpenBotAutomationClient["pending"]>> = {
    prompts: [],
    approvals: [],
    browserTakeovers: [],
  };
  pending = mock(async (_agent: string) => this.cards);
  respond = mock(async (_agent: string, _id: string, _decision: "accept" | "decline") => ({
    ok: true as const,
  }));
  answer = mock(async (_agent: string, _id: string, _answers: Record<string, string[]>) => ({
    ok: true as const,
  }));
  clear = mock(async (_agent: string) => ({ ok: true as const }));
}
let dir: string, store: Store, bridge: Bridge, host: Host;
const send = mock(async (_c: Connection, _chat: Chat, _text: string) => {});
const restart = () => {
  store.close();
  store = Store.open(dir);
  bridge = new Bridge(store, host, send);
};
const allow = (e: InboundMessage) => {
  store.allow(e, e.chat);
  store.setRoute(e, route);
};
let n = 10;
const say = async (e: InboundMessage, text: string) =>
  bridge.receive(changed(e, { text, platformMessageId: String(n++) }));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-"));
  store = Store.open(dir);
  host = new Host();
  send.mockClear();
  bridge = new Bridge(store, host, send);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("deny before persistence; listAllowed and isAllowed are scoped by provider, connection and kind", async () => {
  allow(alice);
  allow(group);
  for (const patch of [
    { selfAuthored: true },
    { chat: { kind: "dm" as const, id: "team" } },
    { provider: "zalo-oa" as const },
    { connectionId: "other" },
    { authorId: "eve" },
  ])
    await bridge.receive(changed(alice, patch));
  await bridge.receive(changed(group, { mentioned: false }));
  expect(store.db.query("SELECT * FROM bridge_jobs").all()).toBeEmpty();
  expect(store.listAllowed(alice)).toEqual([alice.chat, group.chat]);
  expect(store.isAllowed(alice, { kind: "dm", id: "team" })).toBe(false);
  expect(store.listAllowed({ ...alice, connectionId: "other" })).toBeEmpty();
});
test("inbox survives restart; duplicate receives and concurrent ticks enqueue once; serial FIFO per agent", async () => {
  allow(alice);
  allow(group);
  await Promise.all([bridge.receive(alice), bridge.receive(alice), bridge.receive(group)]);
  expect(host.enqueue).not.toHaveBeenCalled();
  restart();
  await Promise.all([bridge.tick(), bridge.tick()]);
  expect(host.enqueue).toHaveBeenCalledTimes(1);
  expect(host.enqueue.mock.calls[0]?.[1]).toContain('"id":"alice"');
  restart();
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(1);
  host.status = "completed";
  await bridge.tick();
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.map(([connection, chat, text]) => [connection, chat, text])).toEqual([
    [{ provider: "zalo-bot", connectionId: "bot" }, alice.chat, "answer-1"],
    [{ provider: "zalo-bot", connectionId: "bot" }, group.chat, "answer-2"],
  ]);
  await bridge.receive(group);
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(2);
});
test("staging is lazy; paths only from trusted hook; stage cannot redirect event or bypass revoke", async () => {
  allow(alice);
  allow(group);
  const stage = mock(async (_e: InboundMessage) => ({ ...group, attachments: ["/staged/ok"] }));
  bridge = new Bridge(store, host, send, stage);
  await bridge.receive({
    ...alice,
    quote: "message quote",
    authorName: "Alice",
    attachments: ["/untrusted"],
    media: [{ url: "https://example.invalid/signed", kind: "image" }],
  });
  expect(stage).not.toHaveBeenCalled();
  await bridge.tick();
  const text = host.enqueue.mock.calls[0]?.[1];
  for (const value of ["Alice", "message quote", "/staged/ok", '"id":"alice"'])
    expect(text).toContain(value);
  for (const value of ["/untrusted", "example.invalid", "team"]) expect(text).not.toContain(value);
  host.status = "completed";
  await bridge.tick();
  stage.mockImplementationOnce(async (e) => {
    store.revoke(e, e.chat);
    store.allow(e, e.chat);
    return { ...group, attachments: [] };
  });
  await bridge.receive(group);
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(1);
});
test("revoke or rebind during polling suppresses outbound forever; agent is not reused early", async () => {
  allow(group);
  allow(alice);
  await bridge.receive(group);
  await bridge.tick();
  await bridge.receive(alice);
  host.delivery.mockImplementationOnce(async (_a, id) => {
    store.setRoute(group, { mode: "direct", agentId: "other" }, group.chat);
    store.setRoute(group, route, group.chat);
    return { id, status: "running", turnId: "turn-1", answer: null, error: null };
  });
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(1);
  expect(host.pending).not.toHaveBeenCalled();
  host.status = "completed";
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(2);
  host.delivery.mockImplementationOnce(async (_a, id) => {
    store.revoke(alice, alice.chat);
    store.allow(alice, alice.chat);
    return { id, status: "completed", turnId: "turn-2", answer: "private", error: null };
  });
  await bridge.tick();
  expect(send).not.toHaveBeenCalled();
});
test("uncertain enqueue reuses identical request after restart; uncertain outbound is not replayed", async () => {
  allow(alice);
  host.enqueue.mockRejectedValueOnce(new Error("connection lost"));
  await bridge.receive(alice);
  await bridge.tick();
  restart();
  store.db.exec("UPDATE bridge_jobs SET due=0");
  await bridge.tick();
  expect(host.enqueue.mock.calls[0]).toEqual(host.enqueue.mock.calls[1]);
  host.status = "completed";
  send.mockRejectedValueOnce(new Error("lost after send"));
  await bridge.tick();
  restart();
  await bridge.tick();
  await bridge.receive(alice);
  await bridge.tick();
  expect(send).toHaveBeenCalledTimes(1);
});
test("unresolved enqueue past host dedupe window is held; new messages cannot join an unknown turn", async () => {
  allow(alice);
  allow(group);
  host.enqueue.mockRejectedValueOnce(new Error("unknown"));
  await bridge.receive(alice);
  await bridge.tick();
  restart();
  await bridge.receive(group);
  store.db.exec("UPDATE bridge_jobs SET started=1,due=0 WHERE started IS NOT NULL");
  await bridge.tick();
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
});
const startCard = async () => {
  allow(group);
  await bridge.receive(group);
  await bridge.tick();
  await bridge.tick();
};
const handle = (verb: string) => {
  const token = send.mock.calls.at(-1)?.[2].match(new RegExp(`/${verb} ([a-f0-9]+)`))?.[1];
  if (!token) throw new Error("card not offered");
  return token;
};
test("uncorrelated, duplicate or conflicting IDs and UI-only requests never expose actionable data", async () => {
  host.cards.approvals = [
    { ...approver, agentId: "other" },
    { ...approver, requestId: "2", deliveryId: "other" },
    { ...approver, requestId: "3", turnId: "older" },
    { ...approver, requestId: "4" },
  ];
  host.cards.prompts = [
    { ...question, requestId: "4" },
    { requestId: "no turn", requiresOpenBot: false, questions: question.questions },
  ];
  host.cards.browserTakeovers = [{ requestId: "browser", requiresOpenBot: true }];
  await startCard();
  expect(send).not.toHaveBeenCalled();
  host.cards.prompts.push({ ...question, requiresOpenBot: true });
  await bridge.tick();
  expect(send.mock.calls[0]?.[2]).toBe("Complete this request in OpenBot.");
  await say(group, "/approve opaque");
  await bridge.tick();
  expect(host.respond).not.toHaveBeenCalled();
});
test("only originating connection, chat kind/id and author can respond with an offered handle; binding survives restart", async () => {
  host.cards.approvals = [approver];
  await startCard();
  expect(send.mock.calls[0]?.[2]).toContain('"permissions"');
  const cmd = `/approve ${handle("approve")}`;
  for (const patch of [
    { authorId: "bob" },
    { connectionId: "other" },
    { provider: "zalo-personal" as const },
    { chat: { kind: "dm" as const, id: "team" }, authorId: "team" },
    { chat: { kind: "group" as const, id: "else" } },
  ]) {
    const stranger = changed(group, patch);
    allow(stranger);
    await say(stranger, cmd);
  }
  await bridge.tick();
  await bridge.tick();
  expect(host.respond).not.toHaveBeenCalled();
  await say(group, cmd);
  restart();
  await bridge.tick();
  expect(host.respond.mock.calls).toEqual([["ada", "opaque", "accept"]]);
  await say(group, cmd);
  await bridge.tick();
  expect(host.respond).toHaveBeenCalledTimes(1);
});
test("correlated multiple questions use exact upstream answers map; reject an incomplete response", async () => {
  host.cards.prompts = [
    {
      ...question,
      questions: [...question.questions, { id: "days", question: "Which days?", options: null }],
    },
  ];
  await startCard();
  const cmd = `/answer ${handle("answer")}`;
  await say(group, `${cmd} Debug`);
  await bridge.tick();
  expect(host.answer).not.toHaveBeenCalled();
  const payload = { build: ["Debug"], days: ["Monday", "Friday"] };
  await say(group, `${cmd} ${JSON.stringify(payload)}`);
  await bridge.tick();
  expect(host.answer.mock.calls).toEqual([["ada", "q", payload]]);
});
test("revalidate complete pending card and policy immediately before answering", async () => {
  host.cards.approvals = [approver];
  await startCard();
  const cmd = `/deny ${handle("deny")}`;
  host.cards.approvals = [{ ...approver, command: "modified" }];
  await say(group, cmd);
  await bridge.tick();
  expect(host.respond).not.toHaveBeenCalled();
  host.cards.approvals = [approver];
  await say(group, cmd);
  host.pending.mockImplementationOnce(async () => {
    store.revoke(group, group.chat);
    store.allow(group, group.chat);
    return host.cards;
  });
  await bridge.tick();
  expect(host.respond).not.toHaveBeenCalled();
});
test("expired or uncertain response is never replayed; OpenBot UI is the fallback", async () => {
  host.cards.prompts = [question];
  await startCard();
  const cmd = `/answer ${handle("answer")} Debug`;
  host.answer.mockRejectedValueOnce(new Error("expired"));
  await say(group, cmd);
  await bridge.tick();
  expect(host.answer.mock.calls).toEqual([["ada", "q", { build: ["Debug"] }]]);
  expect(send.mock.calls.at(-1)?.[2]).toContain("not confirmed");
  restart();
  await say(group, cmd);
  await bridge.tick();
  expect(host.answer).toHaveBeenCalledTimes(1);
});
test("stop/cancel only detaches owned job; /new requires exclusive direct DM and idle agent", async () => {
  allow(group);
  allow(alice);
  await bridge.receive(group);
  await bridge.tick();
  await say({ ...group, authorId: "eve" }, "/cancel");
  await say(alice, "/new");
  await bridge.tick();
  expect(host.clear).not.toHaveBeenCalled();
  await say(group, "stop");
  await bridge.tick();
  expect(send.mock.calls.at(-1)?.[2]).toContain("not cancelled");
  host.status = "completed";
  await bridge.tick();
  expect(send.mock.calls.flat()).not.toContain("answer-1");
  await say(group, "/new");
  await say(alice, "/new");
  await bridge.tick();
  expect(host.clear).not.toHaveBeenCalled();
  store.setRoute(alice, { mode: "orchestrator", agentId: "orch" });
  store.setRoute(alice, route, alice.chat);
  await say(alice, "/new");
  await bridge.tick();
  expect(host.clear.mock.calls).toEqual([["ada"]]);
});
test("wrong delivery and reused turn never expose another answer", async () => {
  allow(group);
  allow(alice);
  await bridge.receive(group);
  await bridge.receive(alice);
  await bridge.tick();
  host.delivery.mockResolvedValueOnce({
    id: "other",
    status: "completed",
    turnId: "turn-2",
    answer: "wrong",
    error: null,
  });
  await bridge.tick();
  expect(send).not.toHaveBeenCalled();
  expect(host.enqueue).toHaveBeenCalledTimes(1);
  store.db.exec("UPDATE bridge_jobs SET due=0");
  host.status = "completed";
  await bridge.tick();
  host.delivery.mockResolvedValueOnce({
    id: "2",
    status: "completed",
    turnId: "turn-1",
    answer: "reused",
    error: null,
  });
  await bridge.tick();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1]).toEqual(group.chat);
});

test("stop arriving during delivery read suppresses that answer; duplicate stop cannot detach a later job", async () => {
  allow(alice);
  await bridge.receive(alice);
  await bridge.tick();
  const stop = { ...alice, text: "/stop", platformMessageId: "stop" };
  host.delivery.mockImplementationOnce(async (_agent, id) => {
    await bridge.receive(stop);
    return { id, status: "completed", turnId: "turn-1", answer: "late", error: null };
  });
  await bridge.tick();
  expect(send).not.toHaveBeenCalled();
  await say(alice, "next turn");
  await bridge.tick();
  await bridge.receive(stop);
  host.status = "completed";
  await bridge.tick();
  expect(send.mock.calls.at(-1)?.[2]).toBe("answer-2");
});

test("opening a phase-one database migrates in place without resubmitting legacy receipts", async () => {
  allow(alice);
  store.record(alice, "legacy");
  store.db.exec(
    `DROP TABLE connections; DROP TRIGGER bridge_route_removed; DROP TRIGGER bridge_send_revoked; DROP TRIGGER bridge_send_rebound; DROP TRIGGER bridge_revoked; DROP TRIGGER bridge_rebound; DROP TABLE bridge_interactions; DROP TABLE bridge_jobs; PRAGMA user_version=1;`,
  );
  restart();
  expect(store.history(alice, alice.chat)[0]?.text).toBe(alice.text);
  await bridge.receive(alice);
  await bridge.tick();
  expect(host.enqueue).not.toHaveBeenCalled();
  await say(alice, "new message");
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(1);
});

test("a missing receipt holds the agent slot across restart; a later chat never joins unknown work", async () => {
  allow(alice);
  allow(group);
  await bridge.receive(alice);
  await bridge.tick();
  host.delivery.mockRejectedValueOnce(new BridgeError("automation", "gone", 404));
  await bridge.receive(group);
  await bridge.tick();
  restart();
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(
    store.db.query("SELECT outcome,event,muted FROM bridge_jobs WHERE phase='held'").get(),
  ).toEqual({ outcome: "delivery-gone", event: null, muted: 1 });
});

test("ambiguous enqueue is logged as held without printing the receipt or retrying", async () => {
  const lines: string[] = [];
  bridge = new Bridge(store, host, send, undefined, new Diagnostics("info", (s) => lines.push(s)));
  allow(alice);
  host.enqueue.mockRejectedValueOnce(new BridgeError("protocol", "private-canary receipt"));
  await bridge.receive(changed(alice, { text: "private-canary inbound" }));
  await bridge.tick();
  await bridge.tick();
  expect(host.enqueue).toHaveBeenCalledTimes(1);
  expect(lines.map((s) => JSON.parse(s))).toContainEqual(
    expect.objectContaining({
      level: "error",
      event: "bridge.finish",
      outcome: "held",
      reason: "ambiguous-receipt",
      provider: "zalo-bot",
    }),
  );
  expect(lines.join("")).not.toContain("private-canary");
});
