import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BridgeError } from "./errors";
import type { Chat, Connection, InboundMessage, Provider, Route } from "./types";

const migrations = [
  `
CREATE TABLE routes (provider TEXT NOT NULL, connection TEXT NOT NULL, scope TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('direct','orchestrator')), agentId TEXT NOT NULL, PRIMARY KEY(provider,connection,scope));
CREATE TABLE allowlist (provider TEXT NOT NULL, connection TEXT NOT NULL, scope TEXT NOT NULL, everyMessage INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(provider,connection,scope));
CREATE TABLE receipts (provider TEXT NOT NULL, connection TEXT NOT NULL, message TEXT NOT NULL, delivery TEXT NOT NULL, PRIMARY KEY(provider,connection,message));
CREATE TABLE history (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, connection TEXT NOT NULL, scope TEXT NOT NULL, authorId TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX history_chat ON history(provider,connection,scope,id);
CREATE TABLE secrets (provider TEXT NOT NULL, connection TEXT NOT NULL, name TEXT NOT NULL, sealed BLOB NOT NULL, PRIMARY KEY(provider,connection,name));`,
  `CREATE TABLE bridge_jobs (
    key TEXT PRIMARY KEY, provider TEXT NOT NULL, connection TEXT NOT NULL, scope TEXT NOT NULL,
    author TEXT NOT NULL, agent TEXT NOT NULL, mode TEXT NOT NULL, event TEXT, command INTEGER NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('waiting','submit','poll','held','done')),
    muted INTEGER NOT NULL DEFAULT 0, delivery TEXT, turn TEXT, body TEXT, target TEXT,
    started INTEGER, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
    visited INTEGER NOT NULL DEFAULT 0, outcome TEXT
  );
  CREATE UNIQUE INDEX bridge_agent_slot ON bridge_jobs(agent) WHERE phase IN ('submit','poll','held');
  CREATE UNIQUE INDEX bridge_delivery ON bridge_jobs(agent,delivery) WHERE delivery IS NOT NULL;
  CREATE UNIQUE INDEX bridge_turn ON bridge_jobs(agent,turn) WHERE turn IS NOT NULL;
  CREATE INDEX bridge_schedule ON bridge_jobs(phase,command,due,visited);
  CREATE INDEX bridge_waiting_agent ON bridge_jobs(agent) WHERE phase='waiting' AND command=0 AND muted=0;
  CREATE INDEX bridge_owner ON bridge_jobs(provider,connection,scope,author,phase);
  CREATE TRIGGER bridge_revoked AFTER DELETE ON allowlist BEGIN
    UPDATE bridge_jobs SET muted=1 WHERE phase!='done' AND provider=OLD.provider AND connection=OLD.connection AND scope=OLD.scope;
  END;
  CREATE TRIGGER bridge_rebound AFTER INSERT ON routes BEGIN
    UPDATE bridge_jobs SET muted=1 WHERE phase!='done' AND provider=NEW.provider AND connection=NEW.connection
    AND (scope=NEW.scope OR (NEW.scope='' AND NOT EXISTS (SELECT 1 FROM routes r WHERE r.provider=NEW.provider AND r.connection=NEW.connection AND r.scope=bridge_jobs.scope)))
    AND (agent!=NEW.agentId OR mode!=NEW.mode);
  END;`,
  `CREATE TABLE bridge_interactions (
    handle TEXT PRIMARY KEY, job TEXT NOT NULL, request TEXT NOT NULL, signature TEXT NOT NULL,
    offered INTEGER NOT NULL DEFAULT 0, UNIQUE(job,request)
  );`,
  `CREATE TABLE connections (
    provider TEXT NOT NULL CHECK(provider IN ('zalo-bot','zalo-oa','zalo-personal')),
    connectionId TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
    externalId TEXT, PRIMARY KEY(provider, connectionId), UNIQUE(provider,externalId));
   CREATE TRIGGER bridge_route_removed AFTER DELETE ON routes BEGIN
    UPDATE bridge_jobs SET muted=1 WHERE provider=OLD.provider AND connection=OLD.connection
      AND (phase!='done' OR outcome='outbound-claimed')
      AND (scope=OLD.scope OR (OLD.scope='' AND NOT EXISTS(SELECT 1 FROM routes r WHERE r.provider=OLD.provider AND r.connection=OLD.connection AND r.scope=bridge_jobs.scope)));
   END;
   CREATE TRIGGER bridge_disabled AFTER UPDATE OF enabled ON connections WHEN NEW.enabled=0 BEGIN
    UPDATE bridge_jobs SET muted=1 WHERE provider=NEW.provider AND connection=NEW.connectionId AND (phase!='done' OR outcome='outbound-claimed');
   END;
   CREATE TRIGGER bridge_send_revoked AFTER DELETE ON allowlist BEGIN
    UPDATE bridge_jobs SET muted=1 WHERE outcome='outbound-claimed' AND provider=OLD.provider AND connection=OLD.connection AND scope=OLD.scope;
   END;
   CREATE TRIGGER bridge_send_rebound AFTER INSERT ON routes BEGIN
    UPDATE bridge_jobs SET muted=1 WHERE outcome='outbound-claimed' AND provider=NEW.provider AND connection=NEW.connection
    AND (scope=NEW.scope OR (NEW.scope='' AND NOT EXISTS (SELECT 1 FROM routes r WHERE r.provider=NEW.provider AND r.connection=NEW.connection AND r.scope=bridge_jobs.scope)))
    AND (agent!=NEW.agentId OR mode!=NEW.mode);
   END;`,
  `DROP TRIGGER IF EXISTS bridge_revoked;
   DROP TRIGGER IF EXISTS bridge_send_revoked;
   CREATE TRIGGER bridge_revoked AFTER DELETE ON allowlist BEGIN
    UPDATE bridge_jobs SET muted=1 WHERE phase!='done' AND provider=OLD.provider AND connection=OLD.connection
      AND (
        scope=OLD.scope
        OR (OLD.scope='["dm","*"]' AND scope LIKE '["dm",%' AND NOT EXISTS (SELECT 1 FROM allowlist a WHERE a.provider=OLD.provider AND a.connection=OLD.connection AND a.scope=bridge_jobs.scope))
        OR (OLD.scope='["group","*"]' AND scope LIKE '["group",%' AND NOT EXISTS (SELECT 1 FROM allowlist a WHERE a.provider=OLD.provider AND a.connection=OLD.connection AND a.scope=bridge_jobs.scope))
      );
   END;
   CREATE TRIGGER bridge_send_revoked AFTER DELETE ON allowlist BEGIN
    UPDATE bridge_jobs SET muted=1 WHERE outcome='outbound-claimed' AND provider=OLD.provider AND connection=OLD.connection
      AND (
        scope=OLD.scope
        OR (OLD.scope='["dm","*"]' AND scope LIKE '["dm",%' AND NOT EXISTS (SELECT 1 FROM allowlist a WHERE a.provider=OLD.provider AND a.connection=OLD.connection AND a.scope=bridge_jobs.scope))
        OR (OLD.scope='["group","*"]' AND scope LIKE '["group",%' AND NOT EXISTS (SELECT 1 FROM allowlist a WHERE a.provider=OLD.provider AND a.connection=OLD.connection AND a.scope=bridge_jobs.scope))
      );
   END;`,
];
export const scope = (chat?: Chat) => (chat ? JSON.stringify([chat.kind, chat.id]) : "");
export const HISTORY_LIMIT = 20;
export class Store {
  readonly db: Database;
  constructor(file: string) {
    this.db = new Database(file, { create: true, strict: true });
    try {
      this.db
        .transaction(() => {
          const version = this.db
            .query<{ user_version: number }, []>("PRAGMA user_version")
            .get()?.user_version;
          if (version === undefined || version > migrations.length)
            throw new BridgeError("schema", "Unsupported database schema");
          migrations.slice(version).forEach((sql, i) => {
            this.db.exec(sql);
            this.db.exec(`PRAGMA user_version=${version + i + 1}`);
          });
        })
        .immediate();
    } catch (error) {
      this.close();
      throw error;
    }
  }
  static open(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return new Store(join(dir, "openbot-zalo.db"));
  }
  close() {
    this.db.close();
  }
  connections(): (Connection & { enabled: number })[] {
    return this.db
      .query<{ provider: Provider; connectionId: string; enabled: number }, []>(
        "SELECT provider,connectionId,enabled FROM connections ORDER BY provider,connectionId",
      )
      .all();
  }
  registered(c: Connection) {
    return this.db
      .query<{ enabled: number }, [string, string]>(
        "SELECT enabled FROM connections WHERE provider=? AND connectionId=?",
      )
      .get(c.provider, c.connectionId);
  }
  register(c: Connection) {
    return !!this.db
      .query("INSERT OR IGNORE INTO connections(provider,connectionId) VALUES(?,?)")
      .run(c.provider, c.connectionId).changes;
  }
  claimIdentity(c: Connection, id: string) {
    return !!this.db
      .query(
        "UPDATE OR IGNORE connections SET externalId=? WHERE provider=? AND connectionId=? AND (externalId IS NULL OR externalId=?)",
      )
      .run(id, c.provider, c.connectionId, id).changes;
  }
  setEnabled(c: Connection, enabled: boolean) {
    this.db
      .query("UPDATE connections SET enabled=? WHERE provider=? AND connectionId=?")
      .run(+enabled, c.provider, c.connectionId);
  }
  removeRoute(c: Connection, chat?: Chat) {
    this.db
      .query("DELETE FROM routes WHERE provider=? AND connection=? AND scope=?")
      .run(c.provider, c.connectionId, scope(chat));
  }
  routes(c: Connection) {
    return this.db
      .query<Route & { scope: string }, [string, string]>(
        "SELECT mode,agentId,scope FROM routes WHERE provider=? AND connection=? ORDER BY scope",
      )
      .all(c.provider, c.connectionId)
      .map(({ scope: key, ...r }) => {
        if (!key) return r;
        const [kind, id] = JSON.parse(key);
        return { ...r, chat: { kind, id } };
      });
  }
  setRoute(c: Connection, route: Route, chat?: Chat) {
    this.db
      .query("INSERT OR REPLACE INTO routes VALUES(?,?,?,?,?)")
      .run(c.provider, c.connectionId, scope(chat), route.mode, route.agentId);
  }
  route(c: Connection, chat: Chat) {
    return this.db
      .query<Route, [string, string, string]>(
        "SELECT mode,agentId FROM routes WHERE provider=? AND connection=? AND scope IN ('',?) ORDER BY scope DESC LIMIT 1",
      )
      .get(c.provider, c.connectionId, scope(chat));
  }
  allow(c: Connection, chat: Chat, everyMessage = false) {
    this.db
      .query("INSERT OR REPLACE INTO allowlist VALUES(?,?,?,?)")
      .run(c.provider, c.connectionId, scope(chat), Number(everyMessage));
  }
  revoke(c: Connection, chat: Chat) {
    this.db
      .query("DELETE FROM allowlist WHERE provider=? AND connection=? AND scope=?")
      .run(c.provider, c.connectionId, scope(chat));
  }
  permissions(c: Connection) {
    return this.db
      .query<{ scope: string; everyMessage: number }, [string, string]>(
        "SELECT scope,everyMessage FROM allowlist WHERE provider=? AND connection=? ORDER BY scope",
      )
      .all(c.provider, c.connectionId)
      .map((row) => {
        const [kind, id] = JSON.parse(row.scope);
        return { chat: { kind, id }, everyMessage: !!row.everyMessage };
      });
  }
  isAllowed(c: Connection, chat: Chat): boolean {
    if (chat.id === "*") return false;
    const wildcard = scope({ kind: chat.kind, id: "*" });
    return !!this.db
      .query("SELECT 1 FROM allowlist WHERE provider=? AND connection=? AND scope IN (?,?) LIMIT 1")
      .get(c.provider, c.connectionId, scope(chat), wildcard);
  }
  listAllowed(c: Connection): Chat[] {
    return this.db
      .query<{ scope: string }, [string, string]>(
        "SELECT scope FROM allowlist WHERE provider=? AND connection=? ORDER BY scope",
      )
      .all(c.provider, c.connectionId)
      .map(({ scope: key }) => {
        const [kind, id] = JSON.parse(key);
        return { kind, id };
      });
  }
  /** Context clear is agent-wide. Permit it only for an explicit, exclusive direct DM binding. */
  canClear(c: Connection, chat: Chat, agent: string) {
    return (
      chat.kind === "dm" &&
      !!this.db
        .query(`SELECT 1 FROM routes WHERE provider=? AND connection=? AND scope=?
      AND mode='direct' AND agentId=? AND (SELECT count(*) FROM routes WHERE agentId=?)=1`)
        .get(c.provider, c.connectionId, scope(chat), agent, agent)
    );
  }
  allowed(m: InboundMessage) {
    if (m.selfAuthored || m.chat.id === "*") return false;
    const exact = scope(m.chat);
    const wildcard = scope({ kind: m.chat.kind, id: "*" });
    const row = this.db
      .query<{ everyMessage: number }, [string, string, string, string, string]>(
        "SELECT everyMessage FROM allowlist WHERE provider=? AND connection=? AND scope IN (?,?) ORDER BY (scope = ?) DESC LIMIT 1",
      )
      .get(m.provider, m.connectionId, exact, wildcard, exact);
    if (!row) return false;
    return m.chat.kind === "dm"
      ? m.chat.id === m.authorId
      : Boolean(row.everyMessage || m.mentioned || m.replyToBot);
  }
  seen(m: InboundMessage) {
    return !!this.db
      .query("SELECT 1 FROM receipts WHERE provider=? AND connection=? AND message=?")
      .get(m.provider, m.connectionId, m.platformMessageId);
  }
  history(c: Connection, chat: Chat) {
    return this.db
      .query<{ authorId: string; text: string }, [string, string, string]>(
        "SELECT authorId,text FROM history WHERE provider=? AND connection=? AND scope=? ORDER BY id",
      )
      .all(c.provider, c.connectionId, scope(chat));
  }
  record(m: InboundMessage, delivery: string) {
    this.db.transaction(() => {
      if (
        !this.db
          .query("INSERT OR IGNORE INTO receipts VALUES(?,?,?,?)")
          .run(m.provider, m.connectionId, m.platformMessageId, delivery).changes
      )
        return;
      const key = [m.provider, m.connectionId, scope(m.chat)] as const;
      this.db
        .query("INSERT INTO history(provider,connection,scope,authorId,text) VALUES(?,?,?,?,?)")
        .run(...key, m.authorId, m.text);
      this.db
        .query(
          "DELETE FROM history WHERE id IN (SELECT id FROM history WHERE provider=? AND connection=? AND scope=? ORDER BY id DESC LIMIT -1 OFFSET ?)",
        )
        .run(...key, HISTORY_LIMIT);
    })();
  }
}
