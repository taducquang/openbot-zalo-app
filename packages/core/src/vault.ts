import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { noDiagnostics } from "./diagnostics";
import { BridgeError } from "./errors";
import type { Store } from "./store";
import type { Connection, Provider } from "./types";

export class Vault {
  readonly #key: Buffer;
  constructor(
    private store: Store,
    keyHex: string | undefined,
    private readonly diagnostics = noDiagnostics,
  ) {
    if (!keyHex || !/^[a-f0-9]{64}$/i.test(keyHex))
      throw new BridgeError("configuration", "ENCRYPTION_KEY must encode 32 bytes as hex");
    this.#key = Buffer.from(keyHex, "hex");
    // Reject a mistyped key before accepting any writes under a different key.
    const existing = store.db
      .query<{ provider: Provider; connectionId: string; name: string }, []>(
        "SELECT provider,connection AS connectionId,name FROM secrets LIMIT 1",
      )
      .get();
    if (existing) this.get(existing, existing.name);
  }
  put(c: Connection, name: string, value: string) {
    try {
      this.write(c, name, value);
    } catch (error) {
      this.diagnostics.record("storage.secret-write", "failed", { provider: c.provider, error });
      throw error;
    }
  }
  private write(c: Connection, name: string, value: string) {
    const id = [c.provider, c.connectionId, name] as const;
    const nonce = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(id)));
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    this.store.db
      .query("INSERT OR REPLACE INTO secrets VALUES(?,?,?,?)")
      .run(...id, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]));
  }
  get(c: Connection, name: string) {
    try {
      return this.read(c, name);
    } catch (error) {
      this.diagnostics.record("storage.secret-read", "failed", { provider: c.provider, error });
      throw error;
    }
  }
  private read(c: Connection, name: string) {
    const id = [c.provider, c.connectionId, name] as const;
    const row = this.store.db
      .query<{ sealed: Uint8Array }, [string, string, string]>(
        "SELECT sealed FROM secrets WHERE provider=? AND connection=? AND name=?",
      )
      .get(...id);
    if (!row) return null;
    try {
      const bytes = row.sealed,
        decipher = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify(id)));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
        "utf8",
      );
    } catch {
      throw new BridgeError("vault", "Secret authentication failed");
    }
  }
}
