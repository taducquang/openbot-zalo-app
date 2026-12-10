# Trace a missing bot reply without sharing private data

Use this when a Zalo Bot Platform connection is missing from `list_connections` or an approved message gets no reply. The recorder runs **only when invoked**, on the operator's machine. It opens the existing SQLite database read-only. It makes no network requests, needs no keys, changes no settings and never sends or replays a message.

For all providers and errors outside the bot delivery path, use the updated service’s [app-wide diagnostic logs](diagnostics.md).

## Record one test

From the bridge's Compose project, use this [standalone file](../apps/server/src/trace-bot.ts). **This also works on the v0.1.0 image**: save and review the file on the host, then pass its local path on stdin. No rebuild, copy into the container, or restart is needed.

```sh
umask 077
docker compose exec -T zalo-bridge bun - < apps/server/src/trace-bot.ts | tee zalo-bot-trace.log
```

For a non-container install, run `bun apps/server/src/trace-bot.ts` as the bridge user with its existing `DATA_DIR`. Use the running instance's data directory, not a fresh checkout's empty database.

If the trace prints a setup issue and exits, there is no need to send anything. If it prints `capture=ready`, send **one fresh, ordinary text message** (not a slash command) from an already approved chat. Let the recorder finish (about two minutes); Ctrl-C stops it early. The report goes only to stdout unless you save it, e.g. with `tee` above. Review and share **only the `zalo-trace` lines**. No shell access, credentials, names, IDs, message text, timestamps, database exports or full service logs are needed. Delete the local report when done.

| Trace output | Meaning / next check |
| --- | --- |
| `bot=not-registered` / `disabled` | The selected bot is absent or disabled **in this database**. Check registration/enablement locally. |
| `bot=select-locally` | Multiple bots are registered. Select the intended connection **privately** with `ZALO_TRACE_CONNECTION` (for Compose, add `-e ZALO_TRACE_CONNECTION` to `exec` after exporting it locally). The value never appears in the report. |
| `policy=no-approved-chat` / `no-route-for-approved-chats` | No allowed chat, or none has a matching default/chat route. Check the intended binding and permission locally; do not open the allowlist to everyone. |
| `policy=has-routable-chat` | At least one approved chat has a route. This does **not** confirm the test chat, agent, transport or Local Scripts permission is correct. |
| `capture=no-new-job` | No new ordinary message reached durable intake on this connection during the capture. Check poll vs webhook, allowlist and group mention/reply policy. It cannot distinguish a provider that never delivered from a pre-intake drop. |
| `phase=waiting / submit / poll` | Stored locally / attempting enqueue / OpenBot receipt recorded. If stuck, check the agent's held work, Local Scripts access or pending interactions, respectively. `http-…` is an observed HTTP status, not a message body. |
| `outcome=unbound / denied` | No route for that message / relay no longer authorized. |
| `phase=held` or `outcome=outbound-claimed` | Enqueue/delivery is ambiguous, or a send is claimed but not confirmed. **Do not blindly retry.** See [operator recovery](operator.md#http-reference). |
| `outcome=sent` | The bridge recorded a successful provider send, not proof that the recipient saw it. Confirm in the original chat. |
| `capture=sample-limit / unavailable` | Busy connection: repeat during a quieter window / the recorder could not read the expected database (check local path, permissions and schema). |

Samples are numbered **only within this run**. They represent new non-command jobs on the chosen connection, not specific people. The recorder polls every two seconds, prints changes only, and stops after eight samples if a ninth appears. Fast intermediate states may not be observed. Existing jobs are excluded; unknown states are reported as `other`, never as raw database values. There is no automatic upload.

## Issue #2 watcher

On [Parts Finder #2](https://github.com/taducquang/openbot-zalo-app/issues/2), a GitHub Action handles **new comments**, not a five-minute timer. The original reporter (including its GitHub App) or a repository owner, member or collaborator can post one redacted recorder report per comment. Start the comment with the contiguous `zalo-trace` lines, optionally in a text code block; a note about what appeared in the chat can follow.

The watcher posts fixed guidance once per recognized report. It does not read the bridge, run commands from comments, call an AI service, change permissions, or close the issue. Prose, quotations, unrecognized results and multi-sample traces are left for a maintainer. Old comments and edits are not replayed. No new comment means no check; a closed issue gets no reply. To stop it independently, disable **Parts Finder issue watcher** in the repository’s Actions tab.
