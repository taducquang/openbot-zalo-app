import type { Diagnostics } from "./diagnostics";
export type Provider = "zalo-bot" | "zalo-oa" | "zalo-personal";
export interface Connection {
  provider: Provider;
  connectionId: string;
}
/** Drivers normalize DM chat IDs to the peer user ID. */
export interface Chat {
  kind: "dm" | "group";
  id: string;
}
export interface InboundMessage extends Connection {
  chat: Chat;
  platformMessageId: string;
  authorId: string;
  text: string;
  selfAuthored: boolean;
  authorName?: string;
  quote?: string;
  media?: Media[];
  attachments?: string[];
  mentioned?: boolean;
  replyToBot?: boolean;
}
export interface MessageBody {
  text: string;
}
export interface ConnectionIdentity extends Connection {
  name: string;
  botUserId: string;
}
export interface ZaloAdapter {
  identify(): Promise<ConnectionIdentity>;
  post(chat: Chat, body: MessageBody): Promise<string>;
}
export interface ZaloTransport {
  start(onMessage: (event: InboundMessage) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
}
export interface ZaloDriver {
  platform: Provider;
  createAdapter(connectionId: string): ZaloAdapter;
  createTransport(identity: ConnectionIdentity): ZaloTransport;
}
export interface Route {
  mode: "direct" | "orchestrator";
  agentId: string;
}

export interface Media {
  kind: "image" | "file";
  url: string;
  name?: string;
}
export interface OutboundBody {
  text: string;
  media?: Media | { kind: "oa-file"; token: string };
}
export interface DriverContext extends Connection {
  diagnostics?: Diagnostics;
  secret(name: string): string | null;
  save(name: string, value: string): void;
  receive(event: InboundMessage): Promise<void>;
  allowed(chat: Chat): boolean;
  /** Pin the provider account before listening or persisting a newly paired session. */
  claimIdentity?(id: string): boolean;
  loadUpload?(url: string): Promise<Buffer>;
  publicBaseUrl: string;
}
/** One runtime per registered connection. Secrets never cross the MCP boundary. */
export interface ProviderRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;
  send(chat: Chat, body: OutboundBody, stillAuthorized?: () => boolean): Promise<void>;
  status(): { state: string; detail?: string };
  webhook?(request: Request): Promise<Response>;
  oauthStart?(): Promise<string>;
  oauthCallback?(url: URL): Promise<boolean>;
  pair?(): Promise<{ state: string; qr?: string }>;
}
