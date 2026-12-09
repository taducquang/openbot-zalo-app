# Operator setup

Keep `ENCRYPTION_KEY` (32 bytes as 64 hex digits), `API_KEY` and provider MCP keys separate. For each key use a cryptographically random value. The CLI uses `API_KEY` from its environment, sends only a header, and defaults to local loopback. Set `ADMIN_BASE_URL` only to a trusted HTTPS origin or use a local tunnel. Do not paste credentials into command arguments or agent chats. For requests containing secrets, feed JSON from mode-0600 files **outside the repo** or directly from a secret manager. Examples below use placeholders, not working secrets.

```sh
bun run admin agents  # checks actual OpenBot discovery + enabled agents
bun run admin list
bun run admin register < /private/new-connection.json
bun run admin status zalo-bot support
```

For service-wide failures, start with the [app-wide diagnostic logs](diagnostics.md). They include infrastructure and background errors even when no bot message is in flight.

### Bot Platform

For an empty connection list or a missing reply, record a short [local bot trace](bot-trace.md). It works on v0.1.0 and does not require sharing identifiers, credentials, or operator access.

Registration body:

```json
{"provider":"zalo-bot","connectionId":"support","credentials":{"botId":"BOT_ID_FROM_GETME","botToken":"REPLACE_WITH_TOKEN"}}
```

Use Bot Creator and its documented [getMe](https://bot.zapps.me/docs/apis/getMe/) to obtain the bot ID. The runtime verifies the ID before polling or sending. For default long-polling leave out `webhookSecret`; remove any existing provider webhook first. [getUpdates](https://bot.zapps.me/docs/apis/getUpdates/) returns **one event**, with no Telegram-style offset or replay API. Inbox persistence and message IDs deduplicate already received events. There is no recovery guarantee between a provider consuming a poll and the local inbox commit.

Alternatively include a unique random `webhookSecret` (32–256 letters/digits/underscore/hyphen). Use the provider's [setWebhook](https://bot.zapps.me/docs/apis/setWebhook/) with the same `secret_token` and `url=https://zalo.xn--yia.net/webhooks/zalo-bot/support`. Do not run polling and a webhook consumer together. The bridge does not silently register or delete live provider webhooks. Incoming messages must have the correct `X-Bot-Api-Secret-Token` and a fresh millisecond message date (±5 min); this provider uses a shared header secret, **not** a body signature. Require TLS. Unsupported events and bot echoes do not trigger turns.

### Official Account

```json
{"provider":"zalo-oa","connectionId":"support-oa","credentials":{"appId":"123","oaId":"456","appSecret":"REPLACE_APP_SECRET","oaSecretKey":"REPLACE_OA_SECRET"}}
```

Use the immutable numeric app and OA IDs **as strings**. Set `PUBLIC_BASE_URL` to the registered HTTPS origin. Register `https://zalo.xn--yia.net/oauth/zalo-oa/support-oa/callback` at Zalo for Developers, enable the user-message webhook events for `https://zalo.xn--yia.net/webhooks/zalo-oa/support-oa`, and grant only the required OAuth/identity and messaging permissions.

```sh
bun run admin enable zalo-oa support-oa
bun run admin oauth-start zalo-oa support-oa   # open returned URL privately as OA admin
bun run admin status zalo-oa support-oa
```

OAuth uses a fresh PKCE verifier, single-use 10-minute state and exact callback OA ID; `getoa` verifies the bearer actually represents that OA. Enable Zalo's state pass-through. Start is operator-authenticated; only callback is public. A restart can resume an unexpired pending state. Refresh runs before expiry with one flight per account; both replacement tokens + expiry are sealed in a single DB write. A persisted consumed marker prevents replay after a crash/timeout. If status becomes `setup_required`, **authorize again**; do not paste an old refresh token back into the DB.

The webhook hashes `appId + exact raw HTTP body + timestamp + oaSecretKey` and verifies `X-ZEvent-Signature: mac=<hex>`, app, recipient OA and freshness. The v3 customer-service API supports DMs, **not** a group fallback. Text and images use the documented CS payload. For files, first obtain a file token through OA's own upload process (PDF/DOC/DOCX/CSV, up to 5 MB); MCP `send_file` takes `fileToken`, not a download URL. Recipient eligibility, cost and quota are controlled by Zalo. Never auto-retry a possibly delivered send.

References: [OAuth](https://developers.zalo.me/docs/official-account/bat-dau/xac-thuc-va-uy-quyen-cho-ung-dung-new), [events and MAC](https://developers.zalo.me/docs/official-account/webhook/tin-nhan/su-kien-nguoi-dung-gui-tin-nhan), [file message](https://developers.zalo.me/docs/official-account/tin-nhan/tin-tu-van/gui-tin-tu-van-dinh-kem-file).

### Personal account

```json
{"provider":"zalo-personal","connectionId":"desk","credentials":{}}
```

Enable the connection and pair only via a trusted operator session:

```sh
bun run admin enable zalo-personal desk
bun packages/zalo-personal/cli/pair.ts \
  http://127.0.0.1:3000/admin/connections/zalo-personal/desk/pair /private/desk.qr.png
```

Scan, confirm on the phone, then delete the PNG. Alternatively, register with `credentials.session` set to the **object** with `imei`, `userAgent`, `cookie` (exported cookie array), optional `language`. See [SDK setup](../packages/zalo-personal/README.md). Pinning prevents a new identity from inheriting an old account's allowlist. Run one Web listener per account. The unofficial SDK may be disconnected, limited, or blocked by Zalo; do not use it for bulk sending. Competing-login/kick stops automatic reconnect. After resolving it, disable and enable the connection to restart.

### Bind and allow

```sh
printf '%s' '{"mode":"orchestrator","agentId":"ACTUAL_AGENT_ID"}' | bun run admin route zalo-bot support
printf '%s' '{"chat":{"kind":"dm","id":"PEER_ID"},"mode":"direct","agentId":"OTHER_AGENT_ID"}' | bun run admin route zalo-bot support
printf '%s' '{"chat":{"kind":"dm","id":"PEER_ID"}}' | bun run admin allow zalo-bot support
bun run admin enable zalo-bot support
```

Use IDs supplied by the account operator (not display names). An allowlisted group normally needs a structured mention/reply. To explicitly opt a group into every message, pass `{"chat":{"kind":"group","id":"GROUP_ID"},"everyMessage":true}`. A DM's sender must match its peer. Never assume two connections with a similar ID refer to the same person. Changing a route or revoking permission suppresses outstanding replies; work already sent cannot be retracted. Disabling an account stops its transport and mutes existing jobs but preserves settings.

### HTTP reference

Auth: `Authorization: Bearer <API_KEY>` **or** `X-API-Key`, not both. No browser origins or query keys. JSON requests need `Content-Type: application/json`; secret-bearing responses are never cached. `C = /admin/connections/:provider/:connectionId`. IDs use 1–64 ASCII letters, digits, underscores or hyphens.

| Endpoint | Behavior |
|---|---|
| `GET /health` | Process liveness only; no account data |
| `GET /admin/agents` | Enabled OpenBot agents |
| `POST /admin/connections`, `GET /admin/connections`, `GET C` | Register disabled / list / inspect policy |
| `POST C/enable`, `POST C/disable` | Start / stop persistently |
| `PUT C/credentials` | Full credentials object; **disabled only**, pinned identity cannot change. OA must reauthorize afterward |
| `PUT C/allowlist`, `DELETE C/allowlist` | Grant `{chat,everyMessage?}` / revoke `{chat}` |
| `PUT C/route`, `DELETE C/route` | Set `{mode,agentId,chat?}` / remove `{chat?}`; omit chat for default |
| `POST C/pair` | Poll personal pairing (operator only) |
| `POST /oauth/zalo-oa/:id/start`, `GET /oauth/zalo-oa/:id/callback` | Obtain private authorize URL / browser callback with code + state |
| `GET C/deliveries`, `GET C/held` | Latest 50 job states / all held slots, without bodies |
| `POST C/held` | Reconcile one held slot with `{key,verifiedAgentIdle:true}` |

**Recovery:** A held slot prevents new turns for that agent after an uncertain/ambiguous enqueue or a delivery that disappears without a terminal status. Disable competing producers; inspect OpenBot until the affected turn has finished and there is no outstanding work for that agent. Only then explicitly release that slot via `bun run admin reconcile PROVIDER ID` with the body on stdin. This never replays the held message or sends an old answer. For an `outbound-claimed` job, verify the actual chat: lack of confirmation does not prove non-delivery.

**Media:** The inbound stager accepts only reviewed HTTPS Zalo CDN hosts, pins to public IPv4 with TLS hostname validation, refuses redirects/proxies, caps each file at 8 MiB and the private store at 128 MiB / 256 files. Four attachments/event; missing or untrusted attachments leave the text/placeholder intact. Files normally expire on the next staging sweep after 24 hours (not an idle-time deletion SLA). Use a dedicated directory, not a shared temp directory. Personal outbound media uses the same bounded fetcher and passes bytes to the SDK, never an arbitrary path. Delivery/job ID tombstones persist for deduplication; monitor DB size and protect it according to your retention policy.
