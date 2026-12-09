# OpenBot Zalo App

Three independent Zalo Marketplace apps will share one inbound bridge. **This is the Phase 1 foundation**, not a deployable Zalo integration. Only `GET /health` is served. There are no provider logins, public webhooks, MCP tools or admin endpoints yet.

## Local development

Install [Bun](https://bun.sh/) (tested with **1.4.5**), then from the workspace root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun test
```

Tests create ephemeral SQLite stores and a mock OpenBot host on `127.0.0.1`. No accounts, live tokens or external services are needed. To exercise the local health endpoint with disposable state:

```sh
DATA_DIR="$(mktemp -d)" ENCRYPTION_KEY="$(openssl rand -hex 32)" bun start
# In a second terminal:
curl http://127.0.0.1:3000/health
```

`PORT` defaults to `3000`. For persistent use, keep `ENCRYPTION_KEY` (64 hex digits) in a secret manager and reuse it; generating a new key makes old vault entries unreadable. `DATA_DIR` defaults to `./data`, containing `openbot-zalo.db`. Credential values are encrypted; chat history is not. Restrict access to the directory and backups.

## Phase 1 plan and status

1. **Workspace and driver contracts** — `packages/core` owns normalized inbound events and adapter/transport interfaces; `apps/server` owns the process boundary. Later provider packages depend on core, not vice versa.
2. **Persistence** — versioned SQLite migrations, AES-256-GCM vault, provider/connection-scoped routes and allowlists, durable message receipts and the latest 20 accepted messages per chat. DM chat IDs must be normalized to the sender's user ID; group IDs use a separate namespace.
3. **Local Scripts client and mock** — agent discovery, enqueue, bounded delivery polling, pending reads, prompt answers, approval decisions and context clear. The client rereads `url` and `token` on each request. It never follows redirects or uses a proxy. Set `OPENBOT_AUTOMATION_DIR` to OpenBot's `automation/` directory and enable **Agent Settings → Permissions → Local scripts**. For a Docker sidecar, share OpenBot's network namespace and mount the discovery directory read-only. A container hostname is not a substitute for `127.0.0.1`.
4. **Routing** — `Router.forward(event)` checks the allowlist and rejects self echoes before enqueue. Groups need a mention or reply-to-bot unless explicitly configured for every message. Both route modes default per connection; a chat override wins but never grants access. Direct routes send a delimited JSON envelope; orchestrator routes also include bounded history. The router records a receipt only after acceptance, coalesces concurrent duplicates in-process, and passes a stable retry key to OpenBot.
5. **Next Phase 1 slice** — persist outstanding deliveries and resume polling across bridge restarts; send answers back via the originating adapter. Correlate pending requests to the delivery/turn, chat and original author before enabling replies; require the OpenBot UI for ambiguous or UI-only requests. The client methods exist, but no automatic approval, question, `/new`, or cancellation handling is enabled.

See upstream [Local Scripts API](https://github.com/nightly-labs/openbot/blob/main/docs/automation.md) for the wire contract. In particular, enqueue returns a `deliveries[]` receipt and `/pending` is **agent-wide**, not chat-specific.

## Marketplace registration targets (Phases 2–4)

When each provider ships, use **Marketplace → Apps → Add custom app** once per row. Select Streamable HTTP and set its `Authorization` header to `Bearer <API_KEY>` via trusted configuration. For the planned `PUBLIC_BASE_URL=https://zalo.xn--yia.net`, the registrations are:

| App name | Server URL |
| --- | --- |
| `zalo-bot` | `https://zalo.xn--yia.net/mcp/zalo-bot` |
| `zalo-oa` | `https://zalo.xn--yia.net/mcp/zalo-oa` |
| `zalo-personal` | `https://zalo.xn--yia.net/mcp/zalo-personal` |

These are outbound tool endpoints, not webhook destinations. Inbound Zalo messages go through the Local Scripts client, not MCP.
