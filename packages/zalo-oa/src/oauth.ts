import { createHash, randomBytes } from "node:crypto";
import {
  type DriverContext,
  equalSecret,
  fetchJson,
  type Http,
  noDiagnostics,
  ProviderError,
} from "@openbot-zalo/core";
import { z } from "zod";

const numericId = z.string().regex(/^\d{1,32}$/);
export const oaConfig = z.strictObject({
  appId: numericId,
  oaId: numericId,
  appSecret: z.string().min(1).max(512),
  oaSecretKey: z.string().min(1).max(512),
});
export type OAConfig = z.infer<typeof oaConfig>;
const token = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[!-~]+$/);
const pairSchema = z.object({
  access: token,
  refresh: token,
  expires: z.number().int().positive(),
});
type Pair = z.infer<typeof pairSchema>;
const reply = z.object({
  access_token: token,
  refresh_token: token,
  expires_in: z.coerce
    .number()
    .int()
    .min(60)
    .max(366 * 86400),
});
const margin = 30_000;
// Exactly one OAuth instance per connection under the server's single-writer process lock.
export class OAuth {
  private operation: Promise<Pair> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private active = false;
  constructor(
    private ctx: DriverContext,
    private config: OAConfig,
    private http: Http,
  ) {}
  private read(): Pair | null {
    const raw = this.ctx.secret("oauthPair");
    return raw && raw !== "null" ? pairSchema.parse(JSON.parse(raw)) : null;
  }
  private schedule(pair: Pair) {
    clearTimeout(this.timer);
    if (!this.active) return;
    this.timer = setTimeout(
      () =>
        (this.ctx.diagnostics ?? noDiagnostics).detached(() => {
          void this.access().catch((error) => {
            this.ctx.diagnostics?.record("oa.refresh", "degraded", {
              provider: this.ctx.provider,
              error,
            });
            // Missing pair = setup_required; never replay a spent token.
          });
        }),
      Math.max(1, Math.min(2_000_000_000, pair.expires - Date.now() - margin)),
    );
    this.timer.unref();
  }
  start() {
    this.active = true;
    const p = this.read();
    if (p) this.schedule(p);
    else
      this.ctx.diagnostics?.record("oa.exchange", "degraded", {
        provider: this.ctx.provider,
        reason: "setup-required",
      });
  }
  async stop() {
    this.active = false;
    clearTimeout(this.timer);
    await this.operation?.catch(() => {});
  }
  state() {
    return !this.active
      ? "stopped"
      : this.operation
        ? "connecting"
        : this.read()
          ? "ready"
          : "setup_required";
  }
  private mustRun() {
    if (!this.active) throw new ProviderError("unavailable");
  }
  private async exchange(fields: Record<string, string>, verifyAccount: boolean): Promise<Pair> {
    const data = reply.safeParse(
      await fetchJson(this.http, "https://oauth.zaloapp.com/v4/oa/access_token", {
        method: "POST",
        headers: {
          secret_key: this.config.appSecret,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ app_id: this.config.appId, ...fields }).toString(),
      }),
    );
    if (!data.success) throw new ProviderError("credentials");
    const { access_token, refresh_token, expires_in } = data.data;
    if (verifyAccount) {
      // oa_id in a browser query is NOT proof of the account the bearer can send as.
      const identity = z
        .object({ error: z.literal(0), data: z.object({ oaid: z.string() }) })
        .safeParse(
          await fetchJson(this.http, "https://openapi.zalo.me/v2.0/oa/getoa", {
            method: "GET",
            headers: { access_token },
          }),
        );
      if (!identity.success || identity.data.data.oaid !== this.config.oaId)
        throw new ProviderError("credentials");
    }
    return {
      access: access_token,
      refresh: refresh_token,
      expires: Date.now() + expires_in * 1000,
    };
  }
  private replace(fields: Record<string, string>, verify: boolean) {
    clearTimeout(this.timer);
    // Commit an unusable marker BEFORE consuming a single-use credential. A crash or timeout
    // cannot replay it. Store both returned tokens+expiry in one authenticated SQLite write.
    this.ctx.save("oauthPair", "null");
    this.operation = this.exchange(fields, verify)
      .then((pair) => {
        this.ctx.save("oauthPair", JSON.stringify(pair));
        this.schedule(pair);
        this.ctx.diagnostics?.record(verify ? "oa.exchange" : "oa.refresh", "ok", {
          provider: this.ctx.provider,
        });
        return pair;
      })
      .catch((error) => {
        this.ctx.diagnostics?.record(verify ? "oa.exchange" : "oa.refresh", "unconfirmed", {
          provider: this.ctx.provider,
          error,
        });
        throw error;
      })
      .finally(() => {
        this.operation = undefined;
      });
    return this.operation;
  }
  async access(): Promise<string> {
    this.mustRun();
    if (this.operation) return (await this.operation).access;
    const pair = this.read();
    if (!pair) throw new ProviderError("credentials");
    if (pair.expires - Date.now() > margin) {
      this.schedule(pair);
      return pair.access;
    }
    return (await this.replace({ grant_type: "refresh_token", refresh_token: pair.refresh }, false))
      .access;
  }
  authorize() {
    this.mustRun();
    const base = new URL(this.ctx.publicBaseUrl);
    if (base.protocol !== "https:") throw new ProviderError("credentials");
    const state = randomBytes(32).toString("base64url"),
      verifier = randomBytes(32).toString("base64url");
    const url = new URL("https://oauth.zaloapp.com/v4/oa/permission");
    const callback = new URL(
      `/oauth/zalo-oa/${encodeURIComponent(this.ctx.connectionId)}/callback`,
      base,
    );
    this.ctx.save("oauthPending", JSON.stringify({ state, verifier, until: Date.now() + 600_000 }));
    url.search = new URLSearchParams({
      app_id: this.config.appId,
      redirect_uri: callback.href,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    return url.href;
  }
  async callback(url: URL) {
    this.mustRun();
    const p = url.searchParams,
      raw = this.ctx.secret("oauthPending");
    const pending = !raw
      ? undefined
      : z
          .object({ state: z.string(), verifier: z.string(), until: z.number() })
          .safeParse(JSON.parse(raw));
    const code = p.get("code");
    if (
      !pending?.success ||
      pending.data.until <= Date.now() ||
      !code ||
      code.length > 2048 ||
      ["code", "state", "oa_id"].some((k) => p.getAll(k).length !== 1) ||
      p.get("oa_id") !== this.config.oaId ||
      !equalSecret(pending.data.state, p.get("state") ?? "") ||
      this.operation
    )
      return false;
    // Consume the state synchronously, before the first await. A newer start invalidates older states.
    this.ctx.save("oauthPending", "null");
    await this.replace(
      { grant_type: "authorization_code", code, code_verifier: pending.data.verifier },
      true,
    );
    return true;
  }
}
