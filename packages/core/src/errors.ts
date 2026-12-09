export class BridgeError extends Error {
  constructor(
    readonly code:
      | "configuration"
      | "lock-unavailable"
      | "schema"
      | "vault"
      | "automation"
      | "protocol",
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}
