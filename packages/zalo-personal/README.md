# Zalo personal runtime

`createRuntime(ctx)` implements the shared `ProviderRuntime` for one personal account. Use one connection and **one active web listener per account**. This is an unofficial Web/PC client; account restrictions remain possible. Opening Zalo Web elsewhere can disconnect the listener. A duplicate-login/kick stops automatic reconnects; resolve the conflict before restarting.

## Protected setup (host contract)

- Bind `ctx.secret` and `ctx.save` to the connection-scoped encrypted vault (persistent `ENCRYPTION_KEY`, 32 bytes encoded as 64 hex digits). The **only vault key is `session`**. It holds one JSON object with `imei`, `userAgent`, `cookie` and optional `language`. `cookie` is an array of browser cookies (`name`, `value`, metadata) or serialized tough-cookie entries (`key`, `value`, metadata); the SDK also accepts `{url, cookies}` browser exports. A raw Cookie header is not supported. Import the whole object in one protected vault write, then `start()`. Never import another account into an existing connection with routes or allowlists for the old account.
- Alternatively, expose `pair()` through a **POST-only authenticated admin handler**, never through MCP, webhooks or health endpoints. Require `Authorization: Bearer <API_KEY>` or `X-API-Key` before invoking the runtime. Use TLS or loopback, `Cache-Control: no-store`, and disable body/header logging. Do not pass secrets in URLs. HTTP route registration and auth belong to the host, not this package.
- `start()` without credentials returns `unpaired`; it does not initiate login. `pair()` starts one QR attempt and returns immediately. Poll the same method: `pairing` may include `qr` (a PNG data URL); `confirm_on_phone` means the code was scanned. `connected` means the listener is online. The runtime discards the QR on scan, expiry, failure or stop, and saves the session only after successful SDK login. `status()` never includes the QR. To retry a failed QR or replace invalid credentials, stop the runtime before calling `pair()` again.
- CLI helper: with `API_KEY` supplied through a protected environment, run `bun packages/zalo-personal/cli/pair.ts <trusted-admin-pair-URL> <new-private-PNG-path>`. Use a private directory, scan the PNG and confirm in the Zalo mobile app, then delete it. The helper never overwrites a file or prints QR bytes. It requires the host's admin handler; it is not a standalone login server. In this app use /admin/connections/zalo-personal/ID/pair on an enabled connection.
- Configure a DM/group allowlist and route **separately**. `ctx.allowed(chat)` must default to false. `ctx.receive(event)` must use the shared router, which applies mention/reply-only policy unless the specific group has an every-message override. The runtime sends structured mention/quote flags; merely writing the account name is not a mention.

## Runtime behavior and verification

Inbound text uses the peer user ID for DMs and thread ID for groups. Both the SDK self flag and sender ID are checked. Outbound text uses `sendMessage(text, id, ThreadType)` with a 20-entry bounded queue and a 2-second minimum interval per runtime. Authorization is rechecked at dispatch, and queued sends cannot cross a reconnect. Structured chat.photo and share.file payloads can be staged after routing authorization. Outbound images (JPEG/PNG/WebP) and documents (PDF/CSV/TXT/DOC/DOCX/XLS/XLSX with the extension in the URL path) use the host’s bounded, DNS-pinned CDN reader; the SDK receives buffers and generated filenames, never remote or local paths. There is no automatic send retry after an ambiguous result.

The SDK maintains the WebSocket ping. The supervisor also checks `keepAlive()` every minute while connected, reports the last successful probe in `status()`, and retries transient failures using jittered exponential backoff capped at a minute. SDK logging and update checks are disabled. Status/errors never include raw SDK responses.

Contract references: installed `zca-js@2.4.0` README and `dist/zalo`, `dist/apis/{loginQR,listen,keepAlive,sendMessage}`, `dist/models/Message` (declarations and implementations).

From this package, with workspace dependencies installed:

```sh
../../node_modules/.bin/tsc -p tsconfig.json
../../node_modules/.bin/biome check .
bun test ./test
```
