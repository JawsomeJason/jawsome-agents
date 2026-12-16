import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  NO_ASK,
  askText,
  buildPlan,
  cursorApproved,
  reviewGroup,
  selfCheck,
} from "../skills/ping/scripts/ping.mjs";

const SME = "<!subteam^S0SME>";
const layout = {
  groups: [
    { team: "example-org/ui" },
    { team: "example-org/ui-sme", subteam: "S0SME" },
  ],
};
const config = {
  channel: "C1",
  user: "UME",
  repos: ["example-org/web"],
  reviewers: { "sme-a": "U2" },
  ticketRegex: "[A-Z]{2,}-\\d+",
  ticketBaseUrl: "https://tracker.example/browse/",
  timezone: "America/New_York",
  layouts: { C1: layout },
};
const plain = { ...config, layouts: undefined };
const NOW = new Date("2030-01-15T15:00:00Z");

const ui = { slug: "ui" };
const sme = { slug: "ui-sme" };
const cursor = (state = "APPROVED") => ({
  author: "cursor",
  bot: true,
  state,
  submittedAt: "2030-01-11T00:00:00Z",
});

const pr = (n, title, o = {}) => ({
  repo: "example-org/web",
  number: n,
  title,
  url: `https://git.example/example-org/web/pull/${n}`,
  branch: `feat/${n}`,
  baseBranch: "main",
  state: "OPEN",
  isDraft: false,
  author: "me",
  reviewRequests: [ui],
  reviews: [],
  latestReviews: [],
  commits: [{ date: "2030-01-10T00:00:00Z" }],
  threads: [],
  checks: [],
  ...o,
});
const link = (n) => `<https://git.example/example-org/web/pull/${n}|#${n}>`;
const line = (n, title) => `${link(n)}: ${title}`;
const jira = (key) => `<https://tracker.example/browse/${key}|${key}>`;

const run = (prs, history = [], cfg = config) =>
  buildPlan({ prs, history, config: cfg, now: NOW });
const sends = (plan) => plan.actions.filter((a) => a.kind === "send");
const messages = (plan) => sends(plan).map((a) => a.args.message);

const a1 = pr(101, "feat(ui): Add the Dialog footer [UI-1]");
const a2 = pr(102, "Fix the Tabs focus ring");
const b1 = pr(201, "Rework the theme tokens", { reviewRequests: [sme] });
const b2 = pr(202, "Add the Select popover", { reviewRequests: [ui, sme] });

test("group A, one pull request: the plain line with its ticket link and nothing else", () => {
  assert.deepEqual(messages(run([a1])), [
    `${line(101, "Add the Dialog footer")} (${jira("UI-1")})`,
  ]);
});

test("group A, several pull requests: a bullet list, no closing line", () => {
  assert.deepEqual(messages(run([a1, a2])), [
    `- ${line(101, "Add the Dialog footer")} (${jira("UI-1")})\n- ${line(102, "Fix the Tabs focus ring")}`,
  ]);
});

test("group B, one pull request: Needs the SME group at the end of the same line", () => {
  assert.deepEqual(messages(run([b1])), [
    `${line(201, "Rework the theme tokens")} Needs ${SME}`,
  ]);
});

test("group B, several pull requests: one Needs line after the list, none on each line", () => {
  const [text] = messages(run([b1, b2]));
  assert.equal(
    text,
    `- ${line(201, "Rework the theme tokens")}\n- ${line(202, "Add the Select popover")}\nNeeds ${SME}`,
  );
  assert.equal(text.split(SME).length, 2);
});

test("both groups in one run: two top-level posts, A before B, and no separate SME message", () => {
  const plan = run([b1, a1, b2, a2]);
  const posted = sends(plan);
  assert.equal(posted.length, 2);
  assert.deepEqual(
    posted.map((a) => a.pr),
    [
      ["example-org/web#101", "example-org/web#102"],
      ["example-org/web#201", "example-org/web#202"],
    ],
  );
  assert.ok(posted.every((a) => !a.args.thread_ts && !a.threadTsFrom));
  assert.doesNotMatch(posted[0].args.message, /Needs/);
  assert.match(posted[1].args.message, /\nNeeds <!subteam\^S0SME>$/);
  assert.equal(plan.actions.length, 2);
});

test("a pull request needing both teams goes to B, with the pull request that needs only the SME group", () => {
  const both = pr(301, "Move the Button recipe", { reviewRequests: [sme, ui] });
  const plan = run([a1, both]);
  assert.deepEqual(messages(plan), [
    `${line(101, "Add the Dialog footer")} (${jira("UI-1")})`,
    `${line(301, "Move the Button recipe")} Needs ${SME}`,
  ]);
  assert.equal(reviewGroup(both, layout).gi, 1);
});

test("no ping: no pending request and Cursor approved is skipped with its reason", () => {
  const done = pr(401, "Tidy the stories", {
    reviewRequests: [],
    latestReviews: [cursor()],
  });
  const plan = run([done, a2]);
  assert.deepEqual(plan.actions[0], {
    id: "a1",
    kind: "skip",
    pr: "example-org/web#401",
    reason: "no code owners; Cursor approved",
  });
  assert.equal(NO_ASK, "no code owners; Cursor approved");
  assert.deepEqual(messages(plan), [line(102, "Fix the Tabs focus ring")]);
});

test("Cursor's approval alone does not skip: a pending request, another approver or another verdict still posts", () => {
  const post = (o) => messages(run([pr(402, "Add the Chip", o)]));
  const want = [line(402, "Add the Chip")];
  assert.deepEqual(post({ latestReviews: [cursor()] }), want);
  assert.deepEqual(
    post({ reviewRequests: [{ login: "sme-a" }], latestReviews: [cursor()] }),
    want,
  );
  assert.deepEqual(
    post({ reviewRequests: [], latestReviews: [cursor("COMMENTED")] }),
    want,
  );
  assert.deepEqual(
    post({
      reviewRequests: [],
      latestReviews: [{ ...cursor(), author: "review-bot" }],
    }),
    want,
  );
  assert.deepEqual(post({ reviewRequests: [] }), want);
});

test("cursorApproved reads the bot's latest review only, whatever the login spelling", () => {
  assert.ok(cursorApproved({ latestReviews: [cursor()] }));
  assert.ok(
    cursorApproved({ latestReviews: [{ ...cursor(), author: "Cursor[bot]" }] }),
  );
  assert.ok(!cursorApproved({ latestReviews: [] }));
  const stale = {
    latestReviews: [cursor()],
    commits: [{ date: "2030-01-12T00:00:00Z" }],
  };
  assert.ok(!cursorApproved(stale), "a push after the approval makes it stale");
  assert.ok(
    cursorApproved({ ...stale, commits: [{ date: "2030-01-11T00:00:00Z" }] }),
  );
  assert.ok(!cursorApproved({}));
});

test("a request for a person or an unlisted team keeps the pull request in A", () => {
  const person = pr(403, "Add the Chip", {
    reviewRequests: [{ login: "sme-a" }, { slug: "design" }],
  });
  assert.equal(reviewGroup(person, layout).gi, 0);
  assert.deepEqual(messages(run([person])), [line(403, "Add the Chip")]);
});

test("a stack lands whole in B when one pull request needs it, base first, with one Needs line", () => {
  const base = pr(501, "Add the Menu base");
  const top = pr(502, "Add the Menu items", {
    baseBranch: "feat/501",
    parent: 501,
    reviewRequests: [sme],
  });
  const plan = run([top, base]);
  assert.equal(sends(plan).length, 1);
  assert.equal(
    messages(plan)[0],
    `Stack, review in this order:\n- ${line(501, "Add the Menu base")}\n- ${line(502, "Add the Menu items")}\nNeeds ${SME}`,
  );
});

test("a related follow-up joins its stack's thread, Needs line included, and a re-ping carries no Needs line", () => {
  const asked = [{ ts: "1700000000.000100", user: "UME", text: link(201) }];
  const child = pr(203, "Add the Select footer", {
    baseBranch: "feat/201",
    parent: 201,
    reviewRequests: [sme],
  });
  const [follow] = run([child], asked).actions;
  assert.equal(follow.args.thread_ts, asked[0].ts);
  assert.equal(
    follow.args.message,
    `${line(203, "Add the Select footer")} Needs ${SME}`,
  );
  const dismissed = {
    ...b1,
    reviews: [
      {
        author: "sme-a",
        state: "DISMISSED",
        submittedAt: "2030-01-05T00:00:00Z",
      },
    ],
    commits: [{ date: "2030-01-14T00:00:00Z" }],
  };
  const [reping] = run([dismissed], asked).actions;
  assert.equal(reping.args.thread_ts, asked[0].ts);
  assert.doesNotMatch(reping.args.message, /Needs/);
});

test("a pull request already pinged is not skipped as no-ask or asked again", () => {
  const asked = [{ ts: "1700000000.000100", user: "UME", text: link(401) }];
  const done = pr(401, "Tidy the stories", {
    reviewRequests: [],
    latestReviews: [cursor()],
    reviewDecision: "APPROVED",
  });
  assert.match(run([done], asked).actions[0].reason, /already approved/);
  assert.equal(sends(run([done], asked)).length, 0);
});

test("the self-check still holds: every pull request is a link and no text carries a signature", () => {
  const plan = run([a1, a2, b1, b2]);
  selfCheck(plan, [a1, a2, b1, b2]);
  assert.throws(
    () =>
      selfCheck(
        {
          actions: [
            {
              id: "a1",
              kind: "send",
              pr: "example-org/web#101",
              args: { message: `${line(101, "x")}\nSent using Claude` },
            },
          ],
        },
        [a1],
      ),
    /Sent using/,
  );
  assert.throws(
    () =>
      selfCheck(
        {
          actions: [
            {
              id: "a1",
              kind: "send",
              pr: "example-org/web#101",
              args: { message: `${line(101, "x")} and #55` },
            },
          ],
        },
        [a1],
      ),
    /not a link/,
  );
});

test("askText leaves a group with no subteam without a closing line", () => {
  assert.equal(
    askText([a2], config, layout.groups[0]),
    line(102, "Fix the Tabs focus ring"),
  );
  assert.equal(
    askText([a2], config, undefined),
    line(102, "Fix the Tabs focus ring"),
  );
});

test("a channel without layouts keeps the plain format and its SME follow-up", () => {
  const requested = { ...a1, reviewRequests: [{ login: "sme-a" }] };
  const actions = run([requested, a2], [], plain).actions;
  assert.equal(
    actions[0].args.message,
    `- ${line(101, "Add the Dialog footer")} (${jira("UI-1")})\n- ${line(102, "Fix the Tabs focus ring")}`,
  );
  assert.equal(actions[1].args.message, `<@U2>, ${link(101)} needs SME`);
  assert.equal(actions[1].threadTsFrom, actions[0].id);
  assert.equal(actions.length, 2);
});

test("a layout on one channel leaves another channel plain", () => {
  const two = {
    ...config,
    channels: { "example-org/web": "C2" },
    layouts: { C1: layout },
  };
  const done = pr(401, "Tidy the stories", {
    reviewRequests: [],
    latestReviews: [cursor()],
  });
  const actions = run([done], { C1: [], C2: [] }, two).actions;
  assert.deepEqual(
    actions.map((a) => a.kind),
    ["send"],
  );
});

test("the script reads pull request data from a file and previews both posts", () => {
  const dir = mkdtempSync(join(tmpdir(), "ping-grouped-"));
  const file = (name, data) => (
    writeFileSync(join(dir, name), JSON.stringify(data)),
    join(dir, name)
  );
  const script = fileURLToPath(
    new URL("../skills/ping/scripts/ping.mjs", import.meta.url),
  );
  const out = execFileSync(
    "node",
    [
      script,
      "--config",
      file("c.json", config),
      "--history",
      file("h.json", []),
      "--pr-data",
      file("p.json", [a1, b1]),
      "--out",
      join(dir, "plan.json"),
      "--now",
      NOW.toISOString(),
      "--dry-run",
    ],
    { encoding: "utf8" },
  );
  const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
  assert.deepEqual(
    plan.actions.map((a) => a.args.message),
    [
      `${line(101, "Add the Dialog footer")} (${jira("UI-1")})`,
      `${line(201, "Rework the theme tokens")} Needs ${SME}`,
    ],
  );
  assert.match(out, /send {2}C1 top-level/);
  for (const groups of [
    [{ team: "noslash" }],
    [{ team: "example-org/ui", subteam: "nope" }],
    [{ team: "example-org/ui", mention: "{who}" }],
    [{ team: "example-org/ui", ask: ["x"] }],
  ]) {
    assert.throws(
      () =>
        execFileSync(
          "node",
          [
            script,
            "--config",
            file("bad.json", { ...config, layouts: { C1: { groups } } }),
            "--history",
            file("h2.json", []),
          ],
          { stdio: "pipe" },
        ),
      /layouts\.C1 needs/,
    );
  }
});
