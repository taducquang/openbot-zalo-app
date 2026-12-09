import {
  Bridge,
  type Connection,
  createMediaStager,
  createUploadReader,
  type DriverContext,
  InputError,
  noDiagnostics,
  OpenBotAutomationClient,
  type Provider,
  type ProviderRuntime,
  type Store,
  type Vault,
} from "@openbot-zalo/core";
import { createRuntime as bot, botConfig } from "@openbot-zalo/zalo-bot";
import { createRuntime as oa, oaConfig } from "@openbot-zalo/zalo-oa";
import { createRuntime as personal, readSession } from "@openbot-zalo/zalo-personal";
import { z } from "zod";
import { type Config, connectionPattern } from "./config";

export const chatSchema = z.strictObject({
  kind: z.enum(["dm", "group"]),
  id: z.string().min(1).max(256),
});
const id = z.string().regex(connectionPattern);
const personalConfig = z.strictObject({ session: z.record(z.string(), z.unknown()).optional() });
const registration = z.discriminatedUnion("provider", [
  z.strictObject({ provider: z.literal("zalo-bot"), connectionId: id, credentials: botConfig }),
  z.strictObject({ provider: z.literal("zalo-oa"), connectionId: id, credentials: oaConfig }),
  z.strictObject({
    provider: z.literal("zalo-personal"),
    connectionId: id,
    credentials: personalConfig,
  }),
]);
type Factory = (ctx: DriverContext) => ProviderRuntime;
const factories: Record<Provider, Factory> = {
  "zalo-bot": bot,
  "zalo-oa": oa,
  "zalo-personal": personal,
};
const key = (c: Connection) => `${c.provider}/${c.connectionId}`;
export class Registry {
  private runtimes = new Map<string, { runtime: ProviderRuntime; provider: Provider }>();
  private transitions = new Map<string, Promise<void>>();
  private closing = false;
  readonly client: OpenBotAutomationClient;
  readonly bridge: Bridge;
  constructor(
    readonly config: Config,
    readonly store: Store,
    private vault: Vault,
    private drivers: Record<Provider, Factory> = factories,
    readonly diagnostics = noDiagnostics,
  ) {
    this.client = new OpenBotAutomationClient(config.automationDir, diagnostics);
    this.bridge = new Bridge(
      store,
      this.client,
      async (c, chat, text, guard) => {
        const runtime = this.runtime(c);
        if (!runtime) throw Error("Connection unavailable");
        await runtime.send(chat, { text }, guard);
      },
      createMediaStager(config.mediaDir, undefined, diagnostics),
      diagnostics,
    );
  }
  connections(provider: Provider) {
    return this.store
      .connections()
      .filter((c) => c.provider === provider && c.enabled)
      .map((c) => c.connectionId);
  }
  runtime(c: Connection) {
    return this.runtimes.get(key(c))?.runtime;
  }
  require(c: Connection) {
    const row = this.store.registered(c);
    if (!row) throw new InputError(404);
    return row;
  }
  configure(data: unknown, replace = false) {
    const parsed = registration.safeParse(data);
    if (!parsed.success) throw new InputError(400);
    const c = parsed.data,
      row = this.store.registered(c);
    if (this.closing || this.transitions.has(key(c)) || (replace ? row?.enabled !== 0 : !!row))
      throw new InputError(409);
    this.store.db.transaction(() => {
      if (!replace) {
        for (const table of [
          "routes",
          "allowlist",
          "secrets",
          "history",
          "receipts",
          "bridge_jobs",
        ]) {
          if (
            this.store.db
              .query(`SELECT 1 FROM ${table} WHERE provider=? AND connection=? LIMIT 1`)
              .get(c.provider, c.connectionId)
          )
            throw new InputError(409); // Never attach orphaned legacy data to a new identity.
        }
        if (!this.store.register(c)) throw new InputError(409);
      }
      switch (c.provider) {
        case "zalo-bot": {
          if (!this.store.claimIdentity(c, c.credentials.botId)) throw new InputError(409);
          for (const { connectionId: other } of this.store
            .connections()
            .filter((a) => a.provider === c.provider)) {
            if (other === c.connectionId) continue;
            const account = { provider: c.provider, connectionId: other };
            if (
              this.vault.get(account, "botToken") === c.credentials.botToken ||
              (c.credentials.webhookSecret &&
                this.vault.get(account, "webhookSecret") === c.credentials.webhookSecret)
            )
              throw new InputError(409);
          }
          this.vault.put(c, "webhookSecret", c.credentials.webhookSecret ?? "");
          break;
        }
        case "zalo-oa": {
          if (
            !this.store.claimIdentity(c, c.credentials.oaId) ||
            (replace && this.vault.get(c, "appId") !== c.credentials.appId)
          )
            throw new InputError(409);
          this.vault.put(c, "oauthPending", "null");
          this.vault.put(c, "oauthPair", "null");
          break;
        }
        case "zalo-personal": {
          if (c.credentials.session) {
            const raw = JSON.stringify(c.credentials.session);
            try {
              readSession(raw);
            } catch {
              throw new InputError(400);
            }
            this.vault.put(c, "session", raw);
          }
          return;
        }
      }
      for (const [k, v] of Object.entries(c.credentials))
        if (v !== undefined) this.vault.put(c, k, v);
    })();
  }
  private async launch(c: Connection) {
    if (this.closing || this.runtime(c)) return;
    let runtime: ProviderRuntime;
    const alive = () => !this.closing && this.runtime(c) === runtime;
    const load = createUploadReader(this.config.mediaDir);
    const ctx: DriverContext = {
      diagnostics: this.diagnostics,
      provider: c.provider,
      connectionId: c.connectionId,
      publicBaseUrl: this.config.publicBaseUrl,
      secret: (k) => this.vault.get(c, k),
      save: (k, v) => this.vault.put(c, k, v),
      loadUpload: (url) => this.diagnostics.observe("media.upload", () => load(url), c.provider),
      allowed: (chat) => {
        const ok = alive() && this.store.isAllowed(c, chat);
        if (!ok)
          this.diagnostics.record("routing.policy", "skipped", {
            provider: c.provider,
            reason: "policy",
          });
        return ok;
      },
      claimIdentity: (id) => alive() && this.store.claimIdentity(c, id),
      receive: async (e) => {
        if (!alive()) throw new InputError(503);
        if (e.provider !== c.provider || e.connectionId !== c.connectionId)
          throw new InputError(400);
        await this.bridge.receive(e);
      },
    };
    try {
      runtime = this.drivers[c.provider](ctx);
    } catch (error) {
      this.diagnostics.record("registry.start", "failed", { provider: c.provider, error });
      throw error;
    }
    this.runtimes.set(key(c), { runtime, provider: c.provider });
    try {
      await this.diagnostics.detached(() => runtime.start());
      this.diagnostics.record("registry.start", "started", { provider: c.provider });
    } catch (error) {
      this.diagnostics.record("registry.start", "failed", { provider: c.provider, error });
      this.runtimes.delete(key(c));
      await runtime.stop();
      throw new InputError(503);
    }
  }
  async restore() {
    for (const c of this.store.connections())
      if (c.enabled) {
        try {
          await this.launch(c);
        } catch {
          // launch logged the stage and provider. Restore the remaining accounts.
        }
      }
  }
  async enable(c: Connection, on: boolean) {
    this.require(c);
    const k = key(c);
    if (this.closing || this.transitions.has(k)) throw new InputError(409);
    const op = Promise.resolve().then(async () => {
      if (on) {
        this.store.setEnabled(c, true);
        await this.launch(c);
      } else {
        this.store.setEnabled(c, false);
        const runtime = this.runtime(c);
        this.runtimes.delete(k);
        if (runtime)
          await this.diagnostics.observe("registry.stop", () => runtime.stop(), c.provider);
      }
    });
    this.transitions.set(k, op);
    try {
      await op;
    } finally {
      this.transitions.delete(k);
    }
  }
  async stop() {
    this.closing = true;
    await Promise.allSettled(this.transitions.values());
    const runtimes = [...this.runtimes.values()];
    this.runtimes.clear();
    await Promise.all(
      runtimes.map(({ runtime, provider }) =>
        this.diagnostics.observe("registry.stop", () => runtime.stop(), provider),
      ),
    );
  }
}
