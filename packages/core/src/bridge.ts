import { createHash, randomBytes } from "node:crypto";
import type { OpenBotAutomationClient } from "./automation";
import { noDiagnostics } from "./diagnostics";
import { BridgeError } from "./errors";
import { clientMessageId, envelopeFor } from "./router";
import { type Store, scope } from "./store";
import type { Chat, Connection, InboundMessage, Provider } from "./types";

type Job = {
  provider: Provider;
  key: string;
  event: string;
  agent: string;
  mode: "direct" | "orchestrator";
  phase: string;
  delivery: string;
  turn: string | null;
  body: string;
  target: string | null;
  muted: number;
  started: number;
  attempts: number;
};
type Item = Awaited<ReturnType<OpenBotAutomationClient["pending"]>>["approvals"][number];
type Card = { item: Item; kind: "approval" | "question" | "browser" };
type Interaction = {
  job: string;
  request: string;
  handle: string;
  signature: string;
  offered: number;
};
const active = "('submit','poll','held')";
const BATCH = 4;
const RETRY_WINDOW = 23 * 3600000; // upstream retains a clientMessageId for 24h
const eventOf = (j: Job): InboundMessage => JSON.parse(j.event);
const fingerprint = (c: Card) => createHash("sha256").update(JSON.stringify(c)).digest("hex");
function command(text: string) {
  if (/^(?:stop|cancel)$/i.test(text.trim()))
    return { verb: text.trim().toLowerCase(), handle: undefined, value: undefined };
  const m = /^\/(approve|deny|answer|new|stop|cancel)(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/i.exec(
    text.trim(),
  );
  return m ? { verb: m[1]?.toLowerCase(), handle: m[2], value: m[3] } : null;
}
function correlated(
  p: Awaited<ReturnType<OpenBotAutomationClient["pending"]>>,
  j: Job,
  turn: string,
) {
  const cards: Card[] = [
    ...p.approvals.map((item) => ({ kind: "approval" as const, item })),
    ...p.prompts.map((item) => ({ kind: "question" as const, item })),
    ...p.browserTakeovers.map((item) => ({ kind: "browser" as const, item })),
  ];
  const ids = new Set<string>(),
    ambig = new Set<string>();
  for (const { item } of cards) {
    if (ids.has(item.requestId)) ambig.add(item.requestId);
    ids.add(item.requestId);
  }
  return cards.filter(
    ({ item }) =>
      !ambig.has(item.requestId) &&
      (item.agentId === undefined || item.agentId === j.agent) &&
      (item.turnId === undefined || item.turnId === turn) &&
      (item.deliveryId === undefined || item.deliveryId === j.delivery) &&
      (item.turnId === turn || item.deliveryId === j.delivery),
  );
}
function questionIds(item: Item): string[] {
  if (!Array.isArray(item.questions) || !item.questions.length) return [];
  const ids: string[] = [];
  for (const q of item.questions) {
    if (
      !q ||
      typeof q.id !== "string" ||
      !q.id ||
      typeof q.question !== "string" ||
      ids.includes(q.id)
    )
      return [];
    ids.push(q.id);
  }
  return ids;
}
function instructions(card: Card, handle: string) {
  const ui = "Complete this request in OpenBot.";
  if (card.kind === "browser" || card.item.requiresOpenBot === true)
    return { text: ui, interactive: false };
  const ids = questionIds(card.item);
  if (card.kind === "question" && (!ids.length || card.item.requiresOpenBot !== false))
    return { text: ui, interactive: false };
  // Never truncate or selectively omit approval details. Large or unrenderable cards stay in the UI.
  const details = JSON.stringify(card.item);
  const syntax =
    card.kind === "approval"
      ? `/approve ${handle} or /deny ${handle}`
      : `/answer ${handle} ${ids.length === 1 ? "TEXT or " : ""}{"QUESTION_ID":["ANSWER"]}`;
  const text = `OpenBot ${card.kind}: ${details}\nReply with ${syntax}`;
  return text.length > 3500 ? { text: ui, interactive: false } : { text, interactive: true };
}
function answers(item: Item, value: string): Record<string, string[]> | null {
  const ids = questionIds(item);
  if (!ids.length || !value.trim()) return null;
  let parsed: unknown;
  if (value.startsWith("{")) {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  } else if (ids.length === 1 && ids[0]) parsed = { [ids[0]]: [value] };
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== ids.length
  )
    return null;
  for (const id of ids) {
    const a = (parsed as Record<string, unknown>)[id];
    if (
      !Object.hasOwn(parsed, id) ||
      !Array.isArray(a) ||
      !a.length ||
      !a.every((v) => typeof v === "string" && v.trim())
    )
      return null;
  }
  if (Buffer.byteLength(JSON.stringify({ answers: parsed })) > 32768) return null;
  return parsed as Record<string, string[]>;
}

/**
 * Use ONE supervisor per database and dedicate its OpenBot agents to this bridge. Local Scripts
 * can coalesce overlapping messages into one turn. A persistent agent slot covers even revoked
 * or locally stopped deliveries until they terminate. This isolates delivery recipients, NOT
 * model memory: an OpenBot agent has a shared context, workspace and tools, including in direct
 * mode. Assign separate agents to unrelated trust domains. A group's replies/cards are visible
 * to the whole group; only the original sender can act. /new is agent-wide, not a privacy fence.
 */
export class Bridge {
  constructor(
    private store: Store,
    private client: OpenBotAutomationClient,
    private send: (
      c: Connection,
      chat: Chat,
      text: string,
      stillAuthorized?: () => boolean,
    ) => Promise<void>,
    private stage?: (event: InboundMessage) => Promise<InboundMessage>,
    private diagnostics = noDiagnostics,
  ) {}
  private running?: Promise<void>;
  private get db() {
    return this.store.db;
  }
  async receive(e: InboundMessage): Promise<void> {
    if (!e.authorId || !e.chat.id || !e.platformMessageId) return;
    const key = clientMessageId(e);
    this.diagnostics.job(e.provider, key, () => {
      try {
        this.persist(e, key);
      } catch (error) {
        this.diagnostics.record("bridge.intake", "failed", { error });
        throw error;
      }
    });
  }
  private persist(e: InboundMessage, key: string) {
    if (!this.store.allowed(e)) {
      this.diagnostics.record("routing.policy", "skipped", { reason: "policy" });
      return;
    }
    if (this.store.seen(e)) {
      this.diagnostics.record("bridge.intake", "duplicate");
      return;
    }
    const r = this.store.route(e, e.chat),
      cmd = command(e.text);
    const event = { ...e };
    delete event.attachments; // untrusted inbound paths
    const owner = [
      e.provider,
      e.connectionId,
      scope(e.chat),
      e.authorId,
      r?.agentId ?? "",
    ] as const;
    let target: string | null = null;
    if (cmd?.verb === "stop" || cmd?.verb === "cancel") {
      target =
        this.db
          .query<{ key: string }, [...typeof owner]>(
            `SELECT key FROM bridge_jobs WHERE provider=? AND connection=? AND scope=? AND author=? AND agent=? AND command=0 AND muted=0 AND phase!='done' ORDER BY (phase!='waiting') DESC,rowid LIMIT 1`,
          )
          .get(...owner)?.key ?? null;
    } else if (cmd?.handle) {
      target =
        this.db
          .query<{ key: string }, [...typeof owner, string]>(
            `SELECT j.key FROM bridge_jobs j JOIN bridge_interactions i ON i.job=j.key WHERE provider=? AND connection=? AND scope=? AND author=? AND agent=? AND j.phase='poll' AND muted=0 AND offered=1 AND handle=?`,
          )
          .get(...owner, cmd.handle)?.key ?? null;
    }
    const inserted = this.db.transaction(() => {
      const added = this.db
        .query(
          `INSERT OR IGNORE INTO bridge_jobs(key,provider,connection,scope,author,agent,mode,event,command,target,phase,outcome) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          key,
          ...owner,
          r?.mode ?? "",
          r ? JSON.stringify(event) : null,
          Number(!!cmd),
          target,
          r ? "waiting" : "done",
          r ? null : "unbound",
        ).changes;
      // A stop received during a poll/stage must suppress the next side effect, not just the next tick.
      // Resolve once, and mutate only for a *new* inbox key. A repeated stop cannot mute a later turn.
      if (added && target && !cmd?.handle && (cmd?.verb === "stop" || cmd?.verb === "cancel"))
        this.db.query("UPDATE bridge_jobs SET muted=1 WHERE key=?").run(target);
      return added;
    })();
    if (!inserted) this.diagnostics.record("bridge.intake", "duplicate");
    else if (!r) this.diagnostics.record("bridge.intake", "degraded", { reason: "unbound" });
    else this.diagnostics.record("bridge.intake", "queued");
  }
  tick(): Promise<void> {
    if (!this.running)
      this.running = Promise.resolve()
        .then(() => this.work())
        .finally(() => {
          delete this.running;
        });
    return this.running;
  }
  private authorized(j: Job) {
    const e = eventOf(j),
      r = this.store.route(e, e.chat);
    return (
      this.store.allowed(e) &&
      r?.mode === j.mode &&
      r.agentId === j.agent &&
      !!this.db.query("SELECT 1 FROM bridge_jobs WHERE key=? AND muted=0").get(j.key)
    );
  }
  private hold(j: Job, outcome: string) {
    this.db.transaction(() => {
      this.db
        .query(
          "UPDATE bridge_jobs SET phase='held',outcome=?,muted=1,event=NULL,body=NULL WHERE key=? AND phase=?",
        )
        .run(outcome, j.key, j.phase);
      this.db.query("DELETE FROM bridge_interactions WHERE job=?").run(j.key);
    })();
    this.diagnostics.record("bridge.finish", "held", { reason: outcome });
  }
  private finish(j: Job, outcome: string) {
    const changed = this.db.transaction(() => {
      const changed = this.db
        .query(
          "UPDATE bridge_jobs SET phase='done',outcome=?,event=NULL,body=NULL WHERE key=? AND phase=?",
        )
        .run(outcome, j.key, j.phase).changes;
      if (changed) this.db.query("DELETE FROM bridge_interactions WHERE job=?").run(j.key);
      return !!changed;
    })();
    if (changed) {
      if (outcome.startsWith("http-"))
        this.diagnostics.record("bridge.finish", "rejected", {
          status: Number(outcome.slice(5)),
          reason: "automation",
        });
      else
        this.diagnostics.record(
          "bridge.finish",
          outcome === "oversize" ? "rejected" : outcome === "denied" ? "skipped" : "ok",
          {
            reason: outcome,
          },
        );
    }
    return changed;
  }
  private async emit(j: Job, text: string) {
    if (!this.authorized(j)) {
      this.diagnostics.record("provider.send", "skipped", { reason: "policy" });
      return;
    }
    const e = eventOf(j);
    await this.diagnostics.observe(
      "provider.send",
      () =>
        this.send({ provider: e.provider, connectionId: e.connectionId }, e.chat, text, () =>
          this.authorized(j),
        ),
      e.provider,
    );
  }
  private async work() {
    const free = `NOT EXISTS(SELECT 1 FROM bridge_jobs b WHERE b.agent=j.agent AND b.phase IN ${active})`;
    for (const selector of [
      "phase='waiting' AND command=1",
      "phase IN ('poll','submit')",
      `phase='waiting' AND command=0 AND (muted OR (${free} AND NOT EXISTS(SELECT 1 FROM bridge_jobs earlier WHERE earlier.agent=j.agent AND earlier.command=0 AND earlier.phase='waiting' AND earlier.muted=0 AND earlier.rowid<j.rowid)))`,
    ]) {
      const jobs = this.db
        .query<Job, [number, number]>(
          `SELECT * FROM bridge_jobs j WHERE ${selector} AND due<=? ORDER BY visited,rowid LIMIT ?`,
        )
        .all(Date.now(), BATCH);
      for (const j of jobs) await this.diagnostics.job(j.provider, j.key, () => this.processJob(j));
    }
  }
  private async processJob(j: Job) {
    this.db.query("UPDATE bridge_jobs SET visited=? WHERE key=?").run(Date.now(), j.key);
    try {
      if (j.phase === "poll") await this.poll(j);
      else if (j.phase === "submit") await this.submit(j);
      else if (!this.authorized(j)) this.finish(j, "denied");
      else if (command(eventOf(j).text)) await this.control(j);
      else await this.prepare(j);
    } catch (error) {
      // Only safe reads, staging and the idempotent enqueue are replayed. A command or
      // provider send is claimed before its side effect, even if the process then dies.
      const status = error instanceof BridgeError ? error.status : undefined;
      const retry = this.db
        .query<{ phase: string }, [number, string, string]>(
          `UPDATE bridge_jobs SET due=?,attempts=attempts+1,outcome=? WHERE key=? AND phase!='done' RETURNING phase`,
        )
        .get(
          Date.now() +
            (status === 429 ? 3600000 : Math.min(60000, 1000 * 2 ** Math.min(j.attempts, 6))),
          status ? `http-${status}` : "unavailable",
          j.key,
        );
      // prepare() can advance to submit before a failing first enqueue. Report the persisted phase.
      const phase = retry?.phase ?? j.phase;
      this.diagnostics.record(
        phase === "poll" ? "bridge.poll" : phase === "submit" ? "bridge.submit" : "bridge.prepare",
        retry ? "retrying" : "failed",
        { error },
      );
    }
  }
  private async prepare(j: Job) {
    const e = eventOf(j);
    // The stage hook may download files but must never be able to change routing or ownership.
    const staged = this.stage ? (await this.stage(eventOf(j))).attachments : undefined;
    if (!this.authorized(j)) {
      this.finish(j, "denied");
      return;
    }
    const body = envelopeFor(
      this.store,
      staged ? { ...e, attachments: staged } : e,
      { agentId: j.agent, mode: j.mode },
      j.key,
    );
    if (body === null) {
      this.finish(j, "oversize");
      return;
    }
    const started = Date.now();
    const got = this.db
      .query(
        `UPDATE bridge_jobs SET phase='submit',body=?,started=?,attempts=0 WHERE key=? AND phase='waiting' AND muted=0 AND NOT EXISTS(SELECT 1 FROM bridge_jobs WHERE agent=? AND phase IN ${active})`,
      )
      .run(body, started, j.key, j.agent).changes;
    if (got) {
      this.diagnostics.record("bridge.prepare", "ok");
      await this.submit({ ...j, phase: "submit", body, started, attempts: 0 }, true);
    }
  }
  private async submit(j: Job, first = false) {
    if (!this.authorized(j) || Date.now() - j.started >= RETRY_WINDOW) {
      // An earlier POST might have succeeded. Never reuse the agent slot for a different chat
      // or replay beyond OpenBot's idempotency window. Operator must reconcile this agent.
      this.hold(j, "enqueue-unknown");
      return;
    }
    let id: string;
    try {
      id = await this.client.enqueue(j.agent, j.body, j.key);
    } catch (err) {
      if (err instanceof BridgeError && err.code === "protocol") {
        this.hold(j, "ambiguous-receipt"); // An accepted POST with no trustworthy delivery ID.
        return;
      }
      // Only an explicit rejection of the *first* POST rules out prior acceptance.
      if (
        first &&
        err instanceof BridgeError &&
        err.status &&
        [400, 403, 404, 413, 415].includes(err.status)
      ) {
        this.finish(j, `http-${err.status}`);
        return;
      }
      throw err;
    }
    this.db.transaction(() => {
      if (
        this.db
          .query("SELECT 1 FROM bridge_jobs WHERE agent=? AND delivery=? AND key!=?")
          .get(j.agent, id, j.key)
      ) {
        this.hold(j, "ambiguous-delivery");
        return;
      }
      this.db
        .query(
          "UPDATE bridge_jobs SET phase='poll',delivery=?,body=NULL,due=0,attempts=0 WHERE key=? AND phase='submit'",
        )
        .run(id, j.key);
      if (this.authorized(j)) this.store.record(eventOf(j), id);
    })();
  }
  private async poll(j: Job) {
    let d: Awaited<ReturnType<OpenBotAutomationClient["delivery"]>>;
    try {
      d = await this.client.delivery(j.agent, j.delivery);
    } catch (err) {
      if (err instanceof BridgeError && err.status === 404) {
        // A gone or foreign receipt is not proof that the queued work finished.
        this.hold(j, "delivery-gone");
        return;
      }
      throw err;
    }
    if (d.id !== j.delivery) throw new BridgeError("protocol", "Mismatched delivery");
    // Detect upstream inconsistencies without attributing a shared/reassigned turn to this chat.
    if (d.turnId && !j.turn) {
      const bound = this.db
        .query("UPDATE OR IGNORE bridge_jobs SET turn=? WHERE key=? AND turn IS NULL")
        .run(d.turnId, j.key).changes;
      if (!bound) this.db.query("UPDATE bridge_jobs SET muted=1 WHERE key=?").run(j.key);
    } else if (j.turn && j.turn !== d.turnId)
      this.db.query("UPDATE bridge_jobs SET muted=1 WHERE key=?").run(j.key);
    if (["failed", "interrupted", "cancelled", "completed"].includes(d.status)) {
      const ok = this.authorized(j),
        text = d.status === "completed" ? d.turnId && d.answer : `OpenBot delivery ${d.status}.`;
      if (d.status !== "completed")
        this.diagnostics.record("bridge.poll", "failed", { reason: d.status });
      else if (ok && !text)
        this.diagnostics.record("bridge.poll", "degraded", { reason: "no-answer" });
      if (this.finish(j, ok && text ? "outbound-claimed" : d.status) && ok && text) {
        await this.emit(j, text);
        this.db.query("UPDATE bridge_jobs SET outcome='sent' WHERE key=?").run(j.key);
      }
      return;
    }
    if (d.status !== "running" || !d.turnId || !this.authorized(j)) return;
    const p = await this.client.pending(j.agent);
    if (!this.authorized(j)) return;
    for (const c of correlated(p, j, d.turnId)) {
      const handle = randomBytes(9).toString("hex"),
        card = instructions(c, handle);
      const added = this.db
        .query(
          "INSERT OR IGNORE INTO bridge_interactions(handle,job,request,signature) VALUES(?,?,?,?)",
        )
        .run(handle, j.key, c.item.requestId, fingerprint(c)).changes;
      if (!added) continue;
      await this.emit(j, card.text); // notify at most once; never enable an uncertain notification
      if (card.interactive && this.authorized(j))
        this.db.query("UPDATE bridge_interactions SET offered=1 WHERE handle=?").run(handle);
      break;
    }
  }
  private async control(j: Job) {
    const e = eventOf(j),
      cmd = command(e.text);
    if (!cmd || !this.authorized(j)) {
      this.finish(j, "denied");
      return;
    }
    if (cmd.verb === "new") {
      const idle = !this.db
        .query(
          `SELECT 1 FROM bridge_jobs WHERE agent=? AND command=0 AND phase!='done' AND (phase!='waiting' OR rowid<(SELECT rowid FROM bridge_jobs WHERE key=?))`,
        )
        .get(j.agent, j.key);
      const ok = !cmd.handle && idle && this.store.canClear(e, e.chat, j.agent);
      if (this.finish(j, ok ? "clear-claimed" : "clear-denied")) {
        if (ok) {
          try {
            await this.client.clear(j.agent);
          } catch {
            // busy (409) or uncertain; do not retry
            await this.emit(j, "Context clear not confirmed. Check the agent in OpenBot.");
            return;
          }
        }
        await this.emit(
          j,
          ok
            ? "Started a new OpenBot chat."
            : "Context clear needs an idle agent bound only to this DM.",
        );
      }
      return;
    }
    if (cmd.verb === "stop" || cmd.verb === "cancel") {
      if (this.finish(j, "stop") && j.target && !cmd.handle)
        await this.emit(
          j,
          "Stopped relaying this delivery. Work already queued in OpenBot is not cancelled.",
        );
      return;
    }
    // Match the full origin again on execution. Never interpret arbitrary request IDs as capabilities.
    const target = this.db
      .query<Job, [string | null, string, string, string, string, string]>(
        `SELECT * FROM bridge_jobs WHERE key=? AND provider=? AND connection=? AND scope=? AND author=? AND agent=? AND phase!='done' AND muted=0`,
      )
      .get(j.target, e.provider, e.connectionId, scope(e.chat), e.authorId, j.agent);
    if (!target || !this.authorized(target)) {
      this.finish(j, "no-owned-target");
      return;
    }
    const binding =
      cmd.handle &&
      this.db
        .query<Interaction, [string, string]>(
          "SELECT * FROM bridge_interactions WHERE handle=? AND job=? AND offered=1",
        )
        .get(cmd.handle, target.key);
    if (!binding || target.phase !== "poll") {
      this.finish(j, "not-offered");
      return;
    }
    const d = await this.client.delivery(j.agent, target.delivery);
    if (
      d.id !== target.delivery ||
      d.status !== "running" ||
      !d.turnId ||
      d.turnId !== target.turn ||
      !this.authorized(j) ||
      !this.authorized(target)
    ) {
      this.finish(j, "stale-delivery");
      return;
    }
    const items = await this.client.pending(j.agent);
    const card = correlated(items, target, d.turnId).find(
      (c) => c.item.requestId === binding.request && fingerprint(c) === binding.signature,
    );
    if (
      !card ||
      !instructions(card, binding.handle).interactive ||
      !this.authorized(j) ||
      !this.authorized(target)
    ) {
      this.finish(j, "stale-request");
      return;
    }
    const payload =
      card.kind === "question" && cmd.verb === "answer" && cmd.value
        ? answers(card.item, cmd.value)
        : null;
    const decision =
      card.kind === "approval" && !cmd.value
        ? cmd.verb === "approve"
          ? "accept"
          : cmd.verb === "deny"
            ? "decline"
            : null
        : null;
    if (!decision && !payload) {
      if (this.finish(j, "invalid-response"))
        await this.emit(j, "Invalid response. Use the syntax shown on the request.");
      return;
    }
    const claimed = this.db.transaction(
      () =>
        this.finish(j, "response-claimed") &&
        !!this.db
          .query("UPDATE bridge_interactions SET offered=0 WHERE handle=? AND offered=1")
          .run(binding.handle).changes,
    )();
    if (!claimed) return;
    try {
      if (decision) await this.client.respond(j.agent, binding.request, decision);
      else if (payload) await this.client.answer(j.agent, binding.request, payload);
    } catch {
      // Never replay a decision on a timeout, 403 (owner only) or 409 (expired).
      await this.emit(j, "Response not confirmed. Check this request in OpenBot.");
    }
  }
}
