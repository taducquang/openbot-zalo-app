import type { EventEmitter } from "node:events";
import { type API, type Credentials, type LoginQRCallback, type Message, Zalo } from "zca-js";

type Events = { connected: []; closed: [number, string]; error: [unknown]; message: [Message] };
export interface Session extends Pick<API, "getOwnId" | "sendMessage" | "keepAlive"> {
  listener: EventEmitter<Events> & {
    start(options: { retryOnClose: boolean }): void;
    stop(): void;
  };
}
export interface Client {
  login(credentials: Credentials): Promise<Session>;
  loginQR(options: Record<string, never>, callback: LoginQRCallback): Promise<Session>;
}
const bounded = Object.assign(
  (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const deadline = AbortSignal.timeout(120_000);
    return fetch(input, {
      ...init,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      proxy: false,
      verbose: false,
    });
  },
  { preconnect: fetch.preconnect },
);
export const client = (): Client =>
  new Zalo({ selfListen: false, logging: false, checkUpdate: false, polyfill: bounded });
