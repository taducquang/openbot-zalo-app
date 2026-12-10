import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, watch } from "./parts-finder-watcher.mjs";

const trace = (...rows) => rows.map((row) => `zalo-trace ${row}`).join("\n");
const capture = (...rows) =>
  trace("bot=enabled", "policy=has-routable-chat", "capture=ready", ...rows);
const sample = (phase, outcome, n = 1) => `sample=${n} phase=${phase} outcome=${outcome}`;

test("recognizes recorder setup results, including the reporter's inline-code format", () => {
  for (const key of ["bot=disabled", "bot=not-registered", "bot=select-locally"]) {
    assert.equal(classify(`\`${trace(key)}\`\n\nA fresh reply has not been verified.`), key);
  }
  for (const key of ["policy=no-approved-chat", "policy=no-route-for-approved-chats"]) {
    assert.equal(classify(trace("bot=enabled", key)), key);
  }
  assert.equal(
    classify(`\`\`\`text\r\n${capture("capture=no-new-job")}\n\`\`\``),
    "capture=no-new-job",
  );
  assert.equal(classify(trace("capture=unavailable")), "capture=unavailable");
});

test("uses the last state of one sample; a claim or hold is not a confirmed provider send", () => {
  const initial = sample("waiting", "none");
  for (const [phase, outcome, key] of [
    ["done", "sent", "sent"],
    ["done", "denied", "denied"],
    ["done", "unbound", "unbound"],
    ["poll", "outbound-claimed", "held"],
    ["held", "enqueue-unknown", "held"],
  ]) {
    assert.equal(classify(capture(initial, sample(phase, outcome), "capture=finished")), key);
  }
  assert.equal(
    classify(
      capture(sample("poll", "outbound-claimed"), sample("done", "sent"), "capture=finished"),
    ),
    "sent",
  );
});

test("no guesses for prose, quoted examples, future formats, incomplete or mixed reports", () => {
  for (const body of [
    null,
    "fresh reply received",
    "> `zalo-trace bot=disabled`",
    "For example:\n\n```\nzalo-trace bot=disabled\n```",
    "x".repeat(16385),
    "zalo-trace bot=disabled extra-private-data",
    trace("bot=unknown"),
    trace("bot=disabled", "bot=enabled"),
    trace("policy=has-routable-chat"),
    capture(),
    capture(sample("poll", "none"), "capture=finished"),
    capture(sample("done", "other"), "capture=finished"),
    capture(sample("done", "sent"), sample("done", "sent", 2), "capture=finished"),
    `${trace("bot=disabled")}\n---\n${trace("capture=no-new-job")}`,
  ])
    assert.equal(classify(body), undefined);
});

function report() {
  const user = { id: 17, login: "reporter[bot]", type: "Bot" };
  return {
    action: "created",
    repository: { full_name: "taducquang/openbot-zalo-app" },
    issue: { number: 2, state: "open", user },
    comment: {
      id: 123,
      user,
      author_association: "NONE",
      body: "`zalo-trace bot=disabled`\n\nPRIVATE-CANARY",
    },
  };
}
function mock(event) {
  const pages = [[event.comment], []];
  const live = { state: "open" };
  const replies = [];
  const check = ({ owner, repo, issue_number }) => {
    assert.deepEqual([owner, repo, issue_number], ["taducquang", "openbot-zalo-app", 2]);
  };
  const issues = {
    listComments() {},
    async get(target) {
      check(target);
      return { data: live };
    },
    async createComment(target) {
      check(target);
      replies.push(target.body);
      pages[1].push({ user: { login: "github-actions[bot]" }, body: target.body });
    },
  };
  const github = {
    rest: { issues },
    paginate: {
      async *iterator(fn, params) {
        assert.equal(fn, issues.listComments);
        check(params);
        for (const data of pages) yield { data };
      },
    },
  };
  return { github, replies, pages, live };
}

test("accepts the reporting App, posts fixed guidance only, and deduplicates paginated reruns", async () => {
  const event = report();
  const { github, replies, pages } = mock(event);
  pages[0].push({
    user: { login: "not-the-watcher" },
    body: "<!-- openbot-zalo:parts-finder:123 -->",
  });
  assert.equal(await watch(github, event), "Posted trace guidance");
  assert.equal(await watch(github, event), "Already answered");
  assert.equal(replies.length, 1);
  assert.match(replies[0], /issuecomment-123/);
  assert.match(replies[0], /enable the existing connection/);
  assert.doesNotMatch(replies[0], /PRIVATE-CANARY/);
});

test("also handles trusted human reports, never treats a send as proof of receipt", async () => {
  const event = report();
  event.comment = {
    ...event.comment,
    user: { id: 21, type: "User" },
    author_association: "MEMBER",
    body: capture(sample("done", "sent"), "capture=finished"),
  };
  const { github, replies } = mock(event);
  assert.equal(await watch(github, event), "Posted trace guidance");
  assert.match(replies[0], /does not prove the recipient saw it/);
});

test("out-of-scope events and unknown reports do not even access the API", async () => {
  for (const change of [
    (e) => {
      e.action = "edited";
    },
    (e) => {
      e.repository.full_name = "elsewhere/fork";
    },
    (e) => {
      e.issue.number = 3;
    },
    (e) => {
      e.issue.pull_request = {};
    },
    (e) => {
      e.issue.state = "closed";
    },
    (e) => {
      e.comment.user = { id: 99, type: "User" };
    },
    (e) => {
      e.comment.user = { id: 98, type: "Bot" };
      e.comment.author_association = "OWNER";
    },
    (e) => {
      e.comment.user.login = "github-actions[bot]";
    },
    (e) => {
      e.comment.id = "untrusted";
    },
  ]) {
    const event = report();
    change(event);
    assert.equal(await watch(null, event), "Ignored");
  }
  const event = report();
  event.comment.body = "still investigating";
  assert.equal(await watch(null, event), "No automated advice");
});

test("does not post on stale, edited, deleted or closed reports", async () => {
  for (const change of [
    ({ pages }) => {
      pages[0] = [];
    },
    ({ pages }) => {
      pages[0] = [{ ...pages[0][0], body: "updated" }];
    },
    ({ live }) => {
      live.state = "closed";
    },
  ]) {
    const event = report();
    const state = mock(event);
    change(state);
    await watch(state.github, event);
    assert.equal(state.replies.length, 0);
  }
});
