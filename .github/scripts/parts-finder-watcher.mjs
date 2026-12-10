const repo = "taducquang/openbot-zalo-app";
const target = { owner: "taducquang", repo: "openbot-zalo-app", issue_number: 2 };
const thread = `https://github.com/${repo}/issues/2`;
const guide = `https://github.com/${repo}/blob/v0.2.0/docs`;
const actionsBot = "github-actions[bot]";

// All public advice is fixed maintainer text. Never quote, log, or execute an issue body.
const advice = new Map([
  [
    "bot=disabled",
    `The selected bot is registered but disabled. Verify the intended chat and route privately, then [enable the existing connection](${thread}#issuecomment-7571185517). No re-registration is needed.`,
  ],
  [
    "bot=not-registered",
    "No matching bot was found in the selected database. First verify the running instance, data directory and connection selection locally; do not create a duplicate registration.",
  ],
  [
    "bot=select-locally",
    "More than one bot is registered. Select the intended connection privately using `ZALO_TRACE_CONNECTION` and rerun the recorder.",
  ],
  [
    "policy=no-approved-chat",
    `No chat is approved on this connection. [Approve only the intended test chat](${thread}#issuecomment-7571375842), using a locally verified ID. Do not broaden access.`,
  ],
  [
    "policy=no-route-for-approved-chats",
    "The approved chats have no matching route. Check the intended chat's override and default route to Parts Finder locally; a route does not grant access.",
  ],
  [
    "capture=no-new-job",
    "No new ordinary message reached durable intake on the selected connection during this capture. This does not prove Zalo lost it. Check the polling/webhook state and the exact chat permission (and mention/reply policy for a group).",
  ],
  [
    "capture=unavailable",
    "The recorder could not read the expected database. Check the running bridge’s data directory, schema and read permissions locally; no database export is needed.",
  ],
  [
    "held",
    `Delivery or enqueue is uncertain. **Do not replay the message.** Check the original chat and use the [operator recovery procedure](${guide}/operator.md#http-reference) before any reconciliation.`,
  ],
  [
    "unbound",
    "The job has no matching route. Check the effective Parts Finder route for the intended chat; leave the allowlist unchanged.",
  ],
  [
    "denied",
    "Relay of the job was denied. Check the connection, the intended chat's permission and effective route locally; do not grant broader access.",
  ],
  [
    "sent",
    "The bridge recorded a provider send for this sample. That does not prove the recipient saw it. Please confirm whether the fresh reply appeared in the original test chat; no message text or IDs are needed.",
  ],
]);

// A report must start with recorder output (optionally fenced or inline-code wrapped).
// An explanatory note after the contiguous trace is fine. Do not mine prose or quoted examples.
export function classify(body) {
  if (typeof body !== "string" || body.length > 16384) return;
  const lines = body
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim().replace(/^`(zalo-trace [^`]+)`$/, "$1"));
  if (/^```(?:text|log|plaintext|console)?$/.test(lines[0])) lines.shift();
  const rows = [];
  while (lines[0]?.startsWith("zalo-trace ")) rows.push(lines.shift().slice(11));
  if (!rows.length || lines.some((line) => line.startsWith("zalo-trace "))) return;

  // Accept full recorder output or a single actionable result. Ignore mixed/unknown reports.
  if (rows.length === 1 && rows[0].startsWith("bot=") && advice.has(rows[0])) return rows[0];
  if (rows[0] === "bot=enabled") rows.shift();
  if (rows.length === 1 && rows[0].startsWith("policy=") && advice.has(rows[0])) return rows[0];
  if (rows[0] === "policy=has-routable-chat") rows.shift();
  if (rows[0] === "capture=ready") rows.shift();
  if (rows.length === 1 && rows[0].startsWith("capture=") && advice.has(rows[0])) return rows[0];
  if (rows.at(-1) === "capture=finished") rows.pop();

  // Follow one capture-local sample, not an arbitrary job on a busy connection.
  let sample;
  let last;
  for (const row of rows) {
    const m =
      /^sample=([1-8]) phase=(waiting|submit|poll|held|done) outcome=(none|sent|denied|unbound|outbound-claimed|enqueue-unknown|ambiguous-receipt|ambiguous-delivery|delivery-gone)$/.exec(
        row,
      );
    if (!m || (sample && m[1] !== sample)) return;
    sample = m[1];
    last = m;
  }
  if (!last) return;
  if (last[2] === "held" || last[3] === "outbound-claimed") return "held";
  if (last[2] === "done" && advice.has(last[3])) return last[3];
}

export async function watch(github, event) {
  const { action, repository, issue, comment } = event;
  if (
    action !== "created" ||
    repository?.full_name !== repo ||
    issue?.number !== 2 ||
    issue.pull_request ||
    issue.state !== "open" ||
    !Number.isSafeInteger(comment?.id) ||
    !comment.user?.id ||
    comment.user.login === actionsBot ||
    !(
      comment.user.id === issue.user?.id ||
      (comment.user.type === "User" &&
        ["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association))
    )
  )
    return "Ignored";

  const result = classify(comment.body);
  if (!result) return "No automated advice";
  const marker = `<!-- openbot-zalo:parts-finder:${comment.id} -->`;
  const api = github.rest.issues;
  let current = false;
  for await (const { data } of github.paginate.iterator(api.listComments, {
    ...target,
    per_page: 100,
  })) {
    for (const row of data) {
      if (row.user?.login === actionsBot && row.body?.startsWith(marker)) return "Already answered";
      if (row.id === comment.id && row.body === comment.body) current = true;
    }
  }
  if (!current) return "Report deleted or changed";
  // A queued/re-run event can describe an issue that has since closed.
  const { data: live } = await api.get(target);
  if (live.state !== "open" || live.pull_request) return "Issue no longer open";
  await api.createComment({
    ...target,
    body: `${marker}\n**Automated trace note** for [this report](${thread}#issuecomment-${comment.id}):\n\n${advice.get(result)}`,
  });
  return "Posted trace guidance";
}
