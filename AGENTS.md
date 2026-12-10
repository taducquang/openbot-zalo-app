# Maintaining openbot-zalo-app

The three-provider bridge shipped in [v0.1.0](https://github.com/taducquang/openbot-zalo-app/releases/tag/v0.1.0). The scaffold, providers, admin tools and Docker sidecar are implemented; this is a maintenance guide, not a plan to build them again. The root [package.json](package.json) is the version source for all three Marketplace apps.

## Where to make changes

| Area | Implementation | Contract to preserve |
| --- | --- | --- |
| Inbound bridge | [packages/core/src](packages/core/src/) | `types.ts` defines the driver boundary; `store.ts` owns versioned SQLite migrations; `vault.ts` seals credentials; `router.ts`, `bridge.ts` and `automation.ts` own routing, durable delivery and the Local Scripts client. |
| Bot Platform | [packages/zalo-bot](packages/zalo-bot/) | Long polling **or** secret-checked webhook. Polling returns one event; there is no offset. Deduplicate by provider message ID within the connection. |
| Official Account | [packages/zalo-oa](packages/zalo-oa/) | Verify the raw-body MAC, timestamp and app/OA identity. Refresh tokens are single-use: serialize exchanges and persist rotation. An uncertain exchange requires reauthorization, not replay. File sends use an OA upload token. |
| Personal account | [packages/zalo-personal](packages/zalo-personal/) | Unofficial `zca-js` listener, QR/session pairing, pinned identity, echo suppression and paced sends. Pass approved media bytes to the SDK, never caller-supplied filesystem paths. |
| HTTP, MCP & operator CLI | [apps/server/src](apps/server/src/) | `index.ts` runs the supervisor; `registry.ts` manages accounts; `http.ts` handles admin/webhook/OAuth routes; `mcp.ts` exposes provider-scoped tools; `cli.ts` is the operator client. |

MCP is **outbound**: keep `/mcp/zalo-bot`, `/mcp/zalo-oa` and `/mcp/zalo-personal` separate, each with its own key and [skill](skills/). Inbound messages do **not** travel over MCP: the provider normalizes the event, the bridge commits it to SQLite, and the worker enqueues it through OpenBot's [Local Scripts API](https://github.com/nightly-labs/openbot/blob/main/docs/automation.md). It polls the receipt and relays the answer to the originating chat. No OpenBot fork is required.

## Invariants to test when changing the bridge

- **Authorization precedes routing.** Connections start disabled; DMs and groups are denied until allowlisted. A direct or orchestrator binding (including a chat override) selects an agent but never grants access. Groups require a structured mention/reply unless explicitly set to every-message. Recheck authorization before outbound side effects, including later chunks.
- **A job belongs to its original account, chat and author.** Use a deterministic client message ID and persistent per-agent slot. OpenBot can coalesce messages into one turn; an agent ID alone is not proof of ownership. Only forward unambiguously matched interactions using the offered one-time handle. UI-only requests stay in OpenBot. Use separate agents for separate trust domains: delivery routing does not isolate an agent's memory or tools.
- **Unknown does not mean failed.** Webhooks acknowledge the durable intake, not agent completion. If a receipt or delivery becomes ambiguous, hold the slot for [operator reconciliation](docs/operator.md#http-reference). Never blindly replay a possibly accepted enqueue, prompt response or provider send. Local stop/cancel mutes relay; it does not cancel work in OpenBot.
- **Keep the local boundary local.** Read the Local Scripts `url` and `token` from `OPENBOT_AUTOMATION_DIR` on every request. Use literal HTTP loopback, no Origin, redirects or proxy. Run one supervisor per database. The [Docker overlay](docker/compose.example.yaml) shares the OpenBot network namespace and mounts the discovery directory read-only; do not publish the Local Scripts port.
- **Keep secrets and untrusted content separate.** The operator `API_KEY` must never be a Marketplace credential; MCP cannot change policy, credentials or pairing. Preserve AES-256-GCM credential storage. The vault does **not** encrypt chat history or staged media. Do not log message bodies, tokens, QRs or OAuth queries. Mark inbound text/history as external data and stage only bounded media from approved HTTPS hosts.

## Development and verification

Use the Bun version pinned in `package.json`, strict TypeScript and Biome. From the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun test
node --test .github/scripts/*.test.mjs
```

Use the [loopback OpenBot mock](packages/core/test/mock-openbot.ts), temporary stores and the affected package's contract tests. For cross-provider or policy changes, also cover the HTTP boundary in [apps/server/test](apps/server/test/). Never use live Zalo accounts in tests. For packaging changes, build with `docker build -f docker/Dockerfile .`; validate the Compose **overlay** with a base OpenBot service as described in [deployment](docs/deployment.md). For performance changes, measure enqueue latency and request counts against the mock before changing the scheduler or introducing another runtime.

## Working agreements

- Proceed through agreed implementation milestones without stopping for routine confirmation. Keep commits focused, add regression coverage for fixes, and run the checks above before committing. When implementation is complete and checks pass, ask **both Polly and Debby** for code review. If they cannot review, report the blocker; a request is not a completed review.
- Use the operator's configured Git name and email for **both** author and committer. Verify with `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT` before committing; if either is a bot or differs from the configured human identity, stop and ask. Do not add Claude/Codex co-authors or AI attribution footers to commits or PR descriptions. Preserve human authorship and co-author trailers. Do not rewrite published history or move a release tag without explicit approval.
- Do not deploy, register live webhooks, pair live accounts or send live Zalo messages without explicit authorization. Use reserved example hosts such as `zalo.example.com` or loopback. Keep operator domains, stack names, credentials, populated env files, databases and session exports out of public examples and Git.
- Verify changing upstream contracts against official Zalo docs and OpenBot's Local Scripts contract. Keep [Marketplace registration examples](README.md#connect-openbot), [skills](skills/), [operator procedures](docs/operator.md) and [deployment instructions](docs/deployment.md) aligned with the implementation.

## CI and releases

[Offline checks](.github/workflows/check.yml) run on pushes, PRs, a daily schedule or manual dispatch. [Issue checks](.github/workflows/issue-checks.yml) test default-branch code for trusted reports or the `run-checks` label; they do not execute issue text or fix issues. [Failure alerts](.github/workflows/failure-alert.yml) track failed default-branch checks/releases. The [Parts Finder watcher](.github/workflows/parts-finder-watcher.yml) replies only to recognized new trace reports on open issue #2 ([scope and controls](docs/bot-trace.md#issue-2-watcher)). None of these monitor production.

To release, bump the root manifest version and merge to `main`. The [release workflow](.github/workflows/release.yml) tests, builds and smoke-tests Linux amd64 and arm64 images, then publishes a matching tag, loadable Docker archives and SHA-256 checksums. Ordinary maintenance changes need no version bump. Do not replace an existing release or treat publishing an archive as deployment.
