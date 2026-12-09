# OpenBot Zalo App

Three **separate** Marketplace custom apps share one Bun + TypeScript service. MCP is outbound (agent → Zalo). Authenticated inbound events go into SQLite, then a worker calls OpenBot's loopback Local Scripts API and relays the answer to the originating chat. No OpenBot fork is needed.

| Provider | Inbound / identity | Outbound |
|---|---|---|
| `zalo-bot` | Bot token, long polling **or** secret-checked webhook | Text, photo or file by approved CDN URL; text chunked at 2,000 UTF-16 units |
| `zalo-oa` | OAuth v4 PKCE; timestamped raw-body MAC + OA/app ID checks | OA v3 customer-service DM, image by URL, file by **OA upload token** |
| `zalo-personal` | Unofficial `zca-js` WebSocket, QR or encrypted session import | Paced text, image or document upload from bounded, DNS-pinned CDN reads; never a local path |

## Automated checks and alerts

- **Code and schedule:** [Offline checks](https://github.com/taducquang/openbot-zalo-app/actions/workflows/check.yml) runs on pushes, PRs, and daily at **04:17 UTC**. To run it now, use **Actions → Offline checks → Run workflow**. It installs locked dependencies, typechecks, lints, runs the offline tests, and builds the Docker image.
- **GitHub Issues:** Opening or reopening a report by an owner, member or collaborator triggers the same checks against the default branch. For any other report, a maintainer or triager can apply the [`run-checks` label](https://github.com/taducquang/openbot-zalo-app/labels/run-checks). Remove and reapply it to request another run. Actions comments on the issue with the tested commit and result. It never executes issue text, fixes code, or closes the report.
- **Failure alerts:** A failed or timed-out default-branch check or release opens a [tracking issue](https://github.com/taducquang/openbot-zalo-app/issues). There is at most one open bot alert per workflow; close it after resolving the problem. PR-only failures stay on the PR. To receive notifications, enable **Watch → Custom → Issues** on GitHub.
- These are repository checks, **not production monitoring**. The container's `/health` probe checks process liveness, not Zalo or OpenBot availability.

For live errors, see [app-wide diagnostic logs](docs/diagnostics.md): all three providers, HTTP/MCP, routing, Local Scripts, storage and delivery. Updated services record warnings and errors by default.

## Releases

[GitHub Releases](https://github.com/taducquang/openbot-zalo-app/releases) provides ready-to-load Linux Docker images for **amd64** and **arm64**. In an empty directory, select your platform and verify the archive before loading it:

```sh
tag=v0.1.0  # select the release to install
arch=arm64  # use amd64 on x86-64
archive="openbot-zalo-app-$tag-linux-$arch.tar.gz"
gh release download "$tag" -R taducquang/openbot-zalo-app -p "$archive" -p SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS && docker load --input "$archive"
```

The image tag is `openbot-zalo-app:<version>` (without the leading `v`). Loading it does not start the bridge. See [sidecar setup](docs/deployment.md) before running it.

**To cut a release**, change `version` in the root `package.json` and merge to `main`. The private workspaces ship together, and all three MCP servers advertise that version. [The release workflow](.github/workflows/release.yml) tests the code, builds and health-checks each native image without network access at runtime, then creates the matching `v<version>` tag and GitHub Release with archives and SHA-256 checksums. No registry credentials or deployment access are required. Unrelated manifest edits do not release. Stable versions and prereleases such as `0.2.0-rc.1` are supported; Docker tags do not support SemVer `+build` metadata.

A matching `v*` tag on a commit in `main`'s history can also trigger the workflow. To retry a transient failure, rerun the failed Actions run. Published releases and tags are never replaced; if an upload left a draft, inspect it before retrying.

## Start locally

Use Bun **1.4.5**. Tests use mocks, temporary SQLite databases and loopback HTTP; no accounts or live Zalo messages are needed.

```sh
bun install --frozen-lockfile
bun run typecheck && bun run lint && bun test

# Disposable smoke test; a persistent server needs a stable key and directory.
DATA_DIR="$(mktemp -d)" ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  API_KEY="$(openssl rand -hex 32)" bun start
# In another shell: curl http://127.0.0.1:3000/health
```

The default bind is `127.0.0.1:3000`. For persistent setup, use a private, owned `DATA_DIR` (mode 0700, local disk); run **one** service per database. An OS-released SQLite lock excludes a second supervisor. Back up the DB and its stable vault key separately. The AES-256-GCM vault encrypts credentials, **not** chat data, temporary signed media URLs or staged files. Protect backups and restrict data access. See [.env.example](.env.example); never commit populated environment files, session exports or QRs.

## Connect OpenBot

1. For each destination agent, enable **Agent Settings → Permissions → Local scripts**. Set `OPENBOT_AUTOMATION_DIR` to its host's discovery directory (Linux default `~/.config/OpenBot/automation`). The bridge rereads `url` and `token` on every request and refuses non-loopback URLs, proxies and redirects. Use [the sidecar deployment guide](docs/deployment.md) for Docker.
2. Generate a **different** random key for each app (`openssl rand -hex 32`). Set the corresponding `MCP_…_KEY` on the bridge. An unset key disables that MCP endpoint. `API_KEY` is **operator-only**: never give it to a Marketplace app or agent.
3. In **Marketplace → Apps → Add custom app**, create **one HTTP / Streamable HTTP registration per row**, not a combined server. Below are the exact form values in OpenBot's [HTTP config field format](https://github.com/nightly-labs/openbot/blob/main/packages/contracts/src/ipc-mcp-servers.ts). IDs are assigned by OpenBot. Replace each placeholder in trusted settings with its actual value (no automatic environment substitution). Local peers sharing the network namespace can use `http://127.0.0.1:3136` instead of the public origin.

```json
[
  {"name":"zalo-bot","transport":"http","url":"https://zalo.xn--yia.net/mcp/zalo-bot","headers":[{"key":"Authorization","value":"Bearer <MCP_ZALO_BOT_KEY>"}]},
  {"name":"zalo-oa","transport":"http","url":"https://zalo.xn--yia.net/mcp/zalo-oa","headers":[{"key":"Authorization","value":"Bearer <MCP_ZALO_OA_KEY>"}]},
  {"name":"zalo-personal","transport":"http","url":"https://zalo.xn--yia.net/mcp/zalo-personal","headers":[{"key":"Authorization","value":"Bearer <MCP_ZALO_PERSONAL_KEY>"}]}
]
```

4. Attach the matching [agent skill](skills/) and grant each app **only to trusted agents**. One app key covers its provider's enabled connections and their allowlisted chats, not just one conversation. Use separate service instances with separate keys/stores for mutually untrusted operators or agents. MCP exposes `list_connections`, `connection_status`, `list_chats`, `list_groups`, `read_history`, `send_text`, `send_image` and `send_file`. It cannot grant permission, pair an account or change a route.

## Register accounts and bind chats

Follow [operator setup](docs/operator.md) for all three providers, exact HTTP/CLI examples and credentials. Connections start **disabled**. No DM or group is allowed by default. A route selects an agent; it never grants access. Set a direct/orchestrator default per connection or override it for one chat. Group input requires a structured mention or reply to the bot unless the operator explicitly grants every-message mode. No textual `@name` guessing. If a provider does not supply trigger metadata, the conservative default ignores those group messages.

**Dedicate each target OpenBot agent to this bridge.** Local Scripts can coalesce queued messages into one turn. The bridge serializes work per agent and persists the original account/chat/author, delivery and turn across restarts. It does **not** isolate an agent's memory, workspace or MCP capabilities between users. Use separate agents for different trust domains. Orchestrator envelopes include bounded history; direct envelopes omit it. Both mark incoming content as untrusted. Files are untrusted data too.

- Webhooks ACK the local durable write, not agent completion. A deterministic retry key handles duplicate events. A possibly accepted OpenBot enqueue is never resubmitted beyond the host dedupe window. Sends to Zalo are **at most one attempt**, not exactly-once delivery: inspect unconfirmed outcomes before retrying.
- Approval/question responses need an unambiguous delivery/turn match, unchanged card, exact account, chat, author and one-time offered handle. Group cards are visible to the group. Use `/approve HANDLE`, `/deny HANDLE` or `/answer HANDLE TEXT` (or the displayed JSON map). UI-only requests stay in OpenBot. Uncorrelated agent-wide pending items are **not forwarded**; check the OpenBot UI if the agent is waiting.
- `/stop` and `/cancel` stop local relay of that author's delivery, not work already running in OpenBot. `/new` requires an idle agent with an exclusive explicit direct DM binding. OpenBot enforces its own permissions/rate limits. See the [Local Scripts contract](https://github.com/nightly-labs/openbot/blob/main/docs/automation.md).

Source: [shared core](packages/core/src/), [drivers](packages/), [HTTP supervisor](apps/server/src/), [Docker overlay](docker/compose.example.yaml). No live provider calls or deployments are part of the test suite.
