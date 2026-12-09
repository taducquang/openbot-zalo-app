export class BridgeError extends Error {
  constructor(
    readonly code: "configuration" | "schema" | "vault" | "automation" | "protocol",
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}
