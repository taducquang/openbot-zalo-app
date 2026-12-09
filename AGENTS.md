# AGENTS.md — `openbot-zalo-app`

> Architecture, engineering rules, and phased implementation plan for integrating **Zalo** (all 3 transports: Zalo Bot Platform, Zalo Official Account API v3, and `zca-js` personal accounts) with **OpenBot** (`nightly-labs/openbot`).

---

## 1. Mission & Product Goals

Build a standalone, production-grade **OpenBot Zalo App** (`taducquang/openbot-zalo-app`) that integrates **3 distinct Zalo providers** with **OpenBot** (`nightly-labs/openbot`, deployed on `sv02.xn--yia.net`) **without maintaining a custom fork of OpenBot**:

1. **`zalo-bot`** — Official **Zalo Bot Platform** (`Zalo Bot Creator`, bot token + long-polling / optional webhook).
2. **`zalo-oa`** — Official **Zalo Official Account (OA) API v3** (OAuth2 token refresh + HTTPS webhook receiver).
3. **`zalo-personal`** — Personal Zalo account via **`zca-js`** (WebSocket listener + QR/cookie login).

Each provider is exposed as its **own distinct app/provider** in OpenBot Marketplace (separate MCP endpoints + skills + per-provider config) while sharing a common routing, security, persistence, and OpenBot bridge core.

---

## 2. How This Integrates With OpenBot (No Fork Required)

Verified against `nightly-labs/openbot`:

- **Outbound (Agent → Zalo) via OpenBot Marketplace Custom Apps (MCP):**
  - OpenBot's **Marketplace → Apps → Add custom app** registers **MCP servers** (Streamable HTTP `/mcp` or `stdio`) + optional Agent Skills (`SKILL.md`).
  - `openbot-zalo-app` exposes **3 separate Streamable HTTP MCP endpoints** so they can be registered individually in OpenBot Marketplace:
    - `POST /mcp/zalo-bot`
    - `POST /mcp/zalo-oa`
    - `POST /mcp/zalo-personal`
  - Each MCP server exposes provider-scoped tools (send text/image/file, list chats/groups, read recent message history, check connection/account status, manage allowlists/routing where permitted).

- **Inbound (Zalo → Agent) via OpenBot Local Scripts API (`docs/automation.md`):**
  - Because MCP is agent-initiated (request/response), inbound Zalo messages cannot trigger OpenBot turns through MCP alone.
  - OpenBot ships a first-class **Local Scripts API** specifically intended for local chat bridges:
    - Enabled per agent in OpenBot under **Agent Settings → Permissions → Local scripts** (rate limit configurable up to `1,000 req/hr` in **Server Settings → Agent defaults → Local scripts**).
    - OpenBot binds `127.0.0.1:<port>` and writes `url`, `token`, and `headers` into `<userData>/automation/` (on `sv02` Docker volume `/data/.config/OpenBot/automation/`).
    - Endpoints used by our bridge:
      - `GET /v1/agents` — discover enabled agents
      - `POST /v1/agents/:agentId/messages` — enqueue inbound Zalo message (`{ text, clientMessageId }`) → returns a `deliveries[]` receipt; select the target recipient’s ID
      - `GET /v1/agents/:agentId/deliveries/:deliveryId` — poll until `completed` / `failed` / `cancelled`, retrieve `answer`
      - `GET /v1/agents/:agentId/pending` — poll for pending questions/approvals while a delivery is running
      - `POST /v1/agents/:agentId/prompts/:requestId/answer` — forward user's Zalo answer to an agent question
      - `POST /v1/agents/:agentId/approvals/:requestId/respond` — forward user's `accept` / `decline` decision from Zalo
      - `POST /v1/agents/:agentId/context/clear` — support explicit `/new` / context-reset command when enabled
  - **CRITICAL Docker / `sv02` Networking Constraint:**
    - OpenBot's Local Scripts listener binds strictly to `127.0.0.1` and returns `403` for any `Origin` header or any `Host` header other than `127.0.0.1:<port>`.
    - Therefore, when deployed on `sv02` (Dokploy, compose `xnyianet-openbot-opityd`, data volume mounted at `/data`), `openbot-zalo-app` MUST support reaching OpenBot via shared network namespace (`network_mode: "service:openbot"` or local sidecar mode) + read-only mount of `/data/.config/OpenBot/automation`, with automatic re-reading of `url` and `token` whenever OpenBot restarts and rotates its port/token.
    - Also support configurable `OPENBOT_AUTOMATION_DIR` and a local mock OpenBot server for offline development and integration testing.

- **Future Upstream / Native Compatibility Boundary:**
  - Model each provider's internal adapter & transport interface closely after OpenBot's [`src/backend/messaging/messaging-types.ts`](https://github.com/nightly-labs/openbot/blob/main/src/backend/messaging/messaging-types.ts) (`MessagingAdapter`, `MessagingTransport`, `MessagingDriver`, `InboundMessage`, `InboundAction`, `MessageBody`, `ConnectionIdentity`).
  - Keep OpenBot-bridge glue separate from the 3 Zalo driver packages so the drivers can also be contributed upstream or dropped into `src/backend/messaging/` later with minimal friction.

---

## 3. Tech Stack & Conventions

- **Runtime & Language:** **Bun + TypeScript** (strict mode).
  - *Why Bun + TS over Rust:* `zca-js` (personal Zalo Web/PC encryption & WebSocket protocol) is only actively maintained in JS/TS; official Zalo Bot SDKs and `@modelcontextprotocol/sdk` are TS-first; and this matches `nightly-labs/openbot`'s exact stack (`Bun + TypeScript + Biome + Effect`).
- **Monorepo Layout (Bun workspaces):**
  ```text
  packages/
    core/           # Shared types (MessagingAdapter/Transport), SQLite store, encrypted secret vault, routing engine, allowlists, idempotency, OpenBot Local Scripts client
    zalo-bot/       # Zalo Bot Platform driver (long-polling + webhook) + MCP tools + skill
    zalo-oa/        # Zalo OA API v3 driver (OAuth2 refresh mutex + MAC-verified webhooks) + MCP tools + skill
    zalo-personal/  # Personal Zalo driver (zca-js WebSocket + QR/cookie login + loop guard + rate limiter) + MCP tools + skill
  apps/
    server/         # Unified HTTP server (Hono / Bun.serve): 3 MCP endpoints, OA/Bot webhooks, admin/QR setup API, health checks, background bridge supervisor
  skills/
    zalo-bot/SKILL.md
    zalo-oa/SKILL.md
    zalo-personal/SKILL.md
  docker/
    Dockerfile
    compose.example.yaml
  ```
- **Formatting & Linting:** Biome (`biome.json`) — run `bun run lint` and `bun run typecheck` cleanly on every change.
- **Testing:** `bun test` (unit + contract tests with mocked Zalo APIs and a mocked OpenBot Local Scripts server; never hit live Zalo endpoints in CI).
- **Persistence:** SQLite (`bun:sqlite`) in `DATA_DIR/openbot-zalo.db` with versioned SQL migrations.
- **Error Handling:** Explicit typed/tagged error classes (never swallow errors silently; log structured context with secrets redacted).

---

## 4. Provider Specifications

### 4.1 `zalo-bot` (Zalo Bot Platform)
- **Auth:** Bot token from Zalo Bot Creator (stored encrypted in SQLite; supports multiple bot connections).
- **Inbound Transport:** Default **long-polling** (`getUpdates` loop with backoff and a durable deduplicating inbox; the documented API returns one event, no offset) so it works without public DNS, plus optional **webhook** endpoint `POST /webhooks/zalo-bot/:connectionId` with secret token verification.
- **Capabilities:** Text messages (auto-chunking to platform limits), images/files (download to `MEDIA_STAGING_DIR` and pass safe path metadata to OpenBot since Local Scripts `/messages` doesn't accept binary uploads), reply-to context, approval/question prompts.

### 4.2 `zalo-oa` (Zalo Official Account API v3)
- **Auth:** `appId`, `appSecret`, `oaSecretKey`, and OAuth2 `access_token` + `refresh_token`.
  - **CRITICAL:** Zalo OA refresh tokens are **single-use** — concurrent refreshes will permanently invalidate the session. Implement a per-connection **async mutex + atomic SQLite transaction** when refreshing tokens, and refresh proactively before expiry.
  - Provide OAuth2 start & callback routes (`/oauth/zalo-oa/:connectionId/start`, `/oauth/zalo-oa/:connectionId/callback`) for clean onboarding via `https://zalo.xn--yia.net` (or configured `PUBLIC_BASE_URL`).
- **Inbound Transport:** HTTPS webhook `POST /webhooks/zalo-oa/:connectionId` routed through Traefik (`*.xn--yia.net` on `sv02`).
  - **MUST verify `X-ZEvent-Signature`** (`mac = "mac=" + sha256(appId + rawBody + timestamp + oaSecretKey)` in constant time) before processing.
  - Return `200 OK` immediately and enqueue processing asynchronously so Zalo never retries due to agent latency.
- **Capabilities:** Text, image, attachment, link/sticker handling; handle OA messaging quota/window errors cleanly and surface actionable status in logs/MCP.

### 4.3 `zalo-personal` (`zca-js`)
- **Auth:** Personal Zalo Web/PC session via `zca-js` (QR login flow exposed via protected admin endpoint + CLI helper, or imported cookie/IMEI/userAgent). Persist session credentials **encrypted at rest** in SQLite.
- **Inbound Transport:** `zca-js` WebSocket listener with supervisor auto-reconnect, jittered exponential backoff, and heartbeat/health reporting.
- **Safety & Anti-Ban Guardrails (Mandatory):**
  - **Default-deny allowlists:** Never respond to any DM or group until its `userId` or `groupId` is explicitly allowlisted.
  - **Self-message loop guard:** Strictly ignore outgoing/self-authored echoes (matching OpenBot's `whatsapp-loop-guard.ts` pattern).
  - **Group trigger policy:** Default to **mention-only or reply-to-bot** in allowlisted groups (optional per-group override for every-message mode).
  - **Outbound rate limiting & pacing:** Per-account token bucket / minimum inter-message delay to avoid VNG anti-spam bans.

---

## 5. Routing, Orchestrator Mode & Approvals

Support **both routing models**, configurable per connection and overridable per chat/group:

1. **Orchestrator Mode (like Telegram/Discord in OpenBot):**
   - Incoming allowed messages route to a designated **Zalo Orchestrator** agent in OpenBot.
   - Include structured envelope metadata (platform, connection name, chat type DM/group, sender name/ID, quoted reply context, recent chat history window, downloaded attachment paths) clearly delimited as external data (never raw unsanitized system instructions).
   - Support group `@mention` / reply-chain detection and `stop` / `cancel` commands.
2. **Direct 1-to-1 Agent Binding (like WhatsApp Agent in OpenBot):**
   - Bind a specific connection (or specific Zalo chat/group) directly to a single OpenBot `agentId`.
3. **Interactive Approvals & Questions:**
   - While polling `GET /v1/agents/:agentId/deliveries/:deliveryId`, also poll `GET /v1/agents/:agentId/pending`.
   - When a prompt or approval arrives (`requiresOpenBot: false`), send a concise formatted prompt to Zalo (e.g., `Reply 1 / approve to accept, 2 / deny to decline`) and track the pending `requestId` for the requesting `authorId` only.
   - If `requiresOpenBot: true` (browser takeover or secret question), notify the user in Zalo to complete it in the OpenBot UI.
4. **Idempotency & History:**
   - Deduplicate inbound Zalo events by `(provider, connectionId, platformMessageId)` in SQLite.
   - Pass deterministic `clientMessageId` to OpenBot's `POST /v1/agents/:agentId/messages`.
   - Store bounded recent chat history per `(provider, connectionId, chatId)` in SQLite so MCP `read_history` and orchestrator context work even when Zalo doesn't expose a history API.

---

## 6. Security Requirements

- **Secret encryption at rest:** Encrypt all bot tokens, OA secrets/OAuth tokens, and `zca-js` cookies in SQLite using AES-256-GCM derived from `ENCRYPTION_KEY` (32-byte key required on startup).
- **Auth on MCP & Admin endpoints:** Require a provider-specific Marketplace key on its `/mcp/*` endpoint and a separate operator `API_KEY` on `/admin/*` and OAuth start (Bearer or X-API-Key).
- **No secrets in logs or git:** Redact tokens, cookies, signatures, and message contents from structured logs. Never commit `.env`, keys, or SQLite DBs.
- **Webhook verification:** Strict constant-time signature validation on all webhook routes; reject unsigned/stale requests.
- **Prompt-injection boundary:** Wrap inbound Zalo text in explicit `--- external zalo message ---` delimiters when forwarding to OpenBot agents, matching OpenBot's `webhook-trigger.ts` convention.

---

## 7. Phased Implementation Roadmap

Work incrementally with tests passing at every phase:

- **Phase 1 — Foundation & OpenBot Bridge (`packages/core`, `apps/server`)**
  - Initialize Bun workspace, TypeScript config, Biome config, SQLite schema/migrations, AES-256-GCM secret store, allowlist & routing store.
  - Implement `OpenBotAutomationClient` (reads `url` + `token` dynamically from `OPENBOT_AUTOMATION_DIR`, handles restart/port rotation, messages, delivery polling, pending prompts/approvals, `context/clear`) with a full mock OpenBot HTTP server for tests.
  - Implement shared `ZaloDriver` / `ZaloAdapter` / `ZaloTransport` interfaces + unified routing engine + approval/question loop.
- **Phase 2 — `zalo-bot` Provider (`packages/zalo-bot`, `skills/zalo-bot`)**
  - Implement Zalo Bot Platform long-polling + optional webhook driver, attachment download/send, MCP endpoint `/mcp/zalo-bot`, OpenBot skill, and unit/integration tests.
- **Phase 3 — `zalo-oa` Provider (`packages/zalo-oa`, `skills/zalo-oa`)**
  - Implement Zalo OA v3 OAuth2 flow + single-use refresh-token mutex, MAC-verified webhook handler, outbound messaging v3 client, MCP endpoint `/mcp/zalo-oa`, OpenBot skill, and tests.
- **Phase 4 — `zalo-personal` Provider (`packages/zalo-personal`, `skills/zalo-personal`)**
  - Integrate `zca-js`, QR login admin flow, encrypted session persistence, reconnect supervisor, loop guard, default-deny allowlist enforcement, rate limiter, MCP endpoint `/mcp/zalo-personal`, OpenBot skill, and tests.
- **Phase 5 — Admin Setup, Docker & `sv02` Dokploy Packaging (`docker/`)**
  - Add protected CLI/HTTP admin endpoints to register connections, manage allowlists/routes, and pair `zca-js` via QR.
  - Build multi-arch `Dockerfile`, `compose.example.yaml` (showing Traefik labels for `zalo.xn--yia.net` and OpenBot shared-network / `/data/.config/OpenBot/automation` sidecar wiring), and deployment docs for `sv02.xn--yia.net`.

---

## 8. Working Agreements for AI Agents

- **Verify before assuming:** Check official Zalo API docs and `nightly-labs/openbot` (`docs/automation.md`, `src/backend/messaging/messaging-types.ts`) when in doubt.
- **Milestones:** Continue through the roadmap without waiting for milestone confirmation. This does not authorize deployment or live Zalo messages.
- **Small, verified commits:** Keep PRs/commits focused per phase; always run `bun run typecheck`, `bun run lint`, and `bun test` before committing.
- **Final code review:** Once implementation is complete and the project checks pass, ask both Polly and Debby to review the code.
- **No live destructive side effects:** Never deploy directly to `sv02` or send live Zalo messages unless explicitly instructed by the user.
- **Document setup clearly:** Keep `README.md` updated with exact OpenBot Marketplace Custom App registration JSON/URLs for all 3 providers (`zalo-bot`, `zalo-oa`, `zalo-personal`).
