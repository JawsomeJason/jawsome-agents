import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  buildPlan,
  groupOf,
  ownersOf,
  parseCodeowners,
} from "../skills/ping/scripts/ping.mjs";

const codeowners = readFileSync(
  new URL("./fixtures/CODEOWNERS", import.meta.url),
  "utf8",
);
const owners = {
  repos: { "example-org/web": { codeowners, requireCodeOwners: true } },
  teams: {
    "example-org/core-sme": ["me", "sme-b", "sme-a", "unmapped"],
    "example-org/core": ["me", "core-a", "sme-a"],
  },
};
const layout = {
  groups: [
    {
      team: "example-org/core-sme",
      mention: "{who}, these need your blessing :wave: :pray:",
    },
    { team: "example-org/core" },
  ],
};
const config = {
  channel: "C1",
  user: "UME",
  repos: ["example-org/web"],
  reviewers: { "sme-a": "U2", "sme-b": "U1", "core-a": "U3" },
  ticketRegex: "[A-Z]{2,}-\\d+",
  ticketBaseUrl: "https://tracker.example/browse/",
  timezone: "America/New_York",
  layouts: { C1: layout },
};
const plain = { ...config, layouts: undefined };
const NOW = new Date("2030-01-15T15:00:00Z");
const sec = (iso) => String(Date.parse(iso) / 1000);

const pr = (n, title, files, o = {}) => ({
  repo: "example-org/web",
  number: n,
  title,
  url: `https://git.example/example-org/web/pull/${n}`,
  branch: `feat/${n}`,
  baseBranch: "main",
  state: "OPEN",
  isDraft: false,
  author: "me",
  reviewRequests: [],
  reviews: [],
  latestReviews: [],
  commits: [{ date: "2030-01-10T00:00:00Z" }],
  threads: [],
  checks: [],
  files,
  ...o,
});
const link = (n) => `<https://git.example/example-org/web/pull/${n}|#${n}>`;
const jira = (key) => `<https://tracker.example/browse/${key}|${key}>`;

const smeAsk = [
  pr(1435, "Lint everything in CI when no diff base is set", [
    "packages/lint-config/index.js",
    "packages/lint-config/index.test.js",
  ]),
  pr(1432, "Scan the PR diff line by line and fail when git diff fails", [
    ".github/actions/secret-scan/action.yml",
  ]),
  pr(1431, "Clear low-effort shortcut comments in the repo scripts", [
    "scripts/a.js",
    ".github/skills/audit/decide.js",
  ]),
  pr(1316, "Rename the story surface helpers to their StorySurface names", [
    ".github/skills/verify/SKILL.md",
    "packages/kit/src/stories/helpers.tsx",
  ]),
  pr(
    1511,
    "Draw inside strokes with one shared insetStroke helper",
    ["packages/kit/preset/preset.ts", ".github/instructions/kit.md"],
    { branch: "feat/DSE-471-inset-stroke" },
  ),
];
const coreAsk = [
  pr(
    1454,
    "Fade only the modal backdrop so the card slides out at full opacity",
    ["packages/kit/preset/recipes/modal.ts"],
    { branch: "fix/DSE-419-backdrop" },
  ),
  pr(1437, "Keep vendor prefixes under the CSS layer provider", [
    "packages/kit/package.json",
    "packages/kit/src/styles/Layer.tsx",
  ]),
  pr(1436, "Deliver a client that finishes init after the provider mounts", [
    "packages/flags/src/client.ts",
  ]),
  pr(1434, "Update useAllEnabledFlags when flags load after mount", [
    "packages/flags/src/useAll.ts",
    "packages/flags/src/useAll.test.ts",
  ]),
  pr(
    1502,
    "Draw the surface as the legacy Paper unless the design flag is current",
    ["packages/kit/preset/recipes/surface.ts"],
    { branch: "feat/DSE-210-surface" },
  ),
];
const run = (prs, history = [], c = config, o = {}) =>
  buildPlan({ prs, history, config: c, owners, now: NOW, ...o });

const SME_POST = [
  `- ${link(1435)}: Lint everything in CI when no diff base is set`,
  `- ${link(1432)}: Scan the PR diff line by line and fail when git diff fails`,
  `- ${link(1431)}: Clear low-effort shortcut comments in the repo scripts`,
  `- ${link(1316)}: Rename the story surface helpers to their StorySurface names`,
  `- ${link(1511)}: Draw inside strokes with one shared insetStroke helper (${jira("DSE-471")})`,
  "<@U1> or <@U2>, these need your blessing :wave: :pray:",
].join("\n");
const CORE_POST = [
  `- ${link(1454)}: Fade only the modal backdrop so the card slides out at full opacity (${jira("DSE-419")})`,
  `- ${link(1437)}: Keep vendor prefixes under the CSS layer provider`,
  `- ${link(1436)}: Deliver a client that finishes init after the provider mounts`,
  `- ${link(1434)}: Update useAllEnabledFlags when flags load after mount`,
  `- ${link(1502)}: Draw the surface as the legacy Paper unless the design flag is current (${jira("DSE-210")})`,
].join("\n");

test("grouped channel: both posts come out byte for byte, split by who must approve", () => {
  const sends = run([...smeAsk, ...coreAsk]).actions;
  assert.deepEqual(
    sends.map((a) => a.kind),
    ["send", "send"],
  );
  assert.equal(sends[0].args.message, SME_POST);
  assert.equal(sends[1].args.message, CORE_POST);
  assert.deepEqual(
    sends.map((a) => a.args.thread_ts),
    [undefined, undefined],
  );
  assert.equal(sends[0].threadTsFrom, undefined);
});

test("grouped channel: input order does not decide the group, the owned files do", () => {
  const sends = run([
    ...coreAsk.slice(0, 2),
    ...smeAsk,
    ...coreAsk.slice(2),
  ]).actions;
  assert.deepEqual(
    sends[0].pr,
    smeAsk.map((p) => `example-org/web#${p.number}`),
  );
  assert.deepEqual(
    sends[1].pr,
    coreAsk.map((p) => `example-org/web#${p.number}`),
  );
});

test("grouped channel: the mention line asks the team minus the author, sorted, and skips unmapped members", () => {
  const [a] = run([smeAsk[0]]).actions;
  assert.equal(
    a.args.message,
    `${link(1435)}: Lint everything in CI when no diff base is set\n<@U1> or <@U2>, these need your blessing :wave: :pray:`,
  );
  const other = run([{ ...smeAsk[0], author: "sme-b" }]).actions[0];
  assert.match(other.args.message, /\n<@U2>, these need/);
});

test("grouped channel: named people override the team, and the author is still left out", () => {
  const named = {
    ...config,
    layouts: {
      C1: {
        groups: [
          { ...layout.groups[0], ask: ["core-a", "sme-a"] },
          layout.groups[1],
        ],
      },
    },
  };
  assert.match(
    run([smeAsk[0]], [], named).actions[0].args.message,
    /\n<@U2> or <@U3>, these need/,
  );
  assert.match(
    run([{ ...smeAsk[0], author: "core-a" }], [], named).actions[0].args
      .message,
    /\n<@U2>, these need/,
  );
});

test("grouped channel: nobody to ask means a skip, never a post with no one named", () => {
  const alone = {
    ...owners,
    teams: { ...owners.teams, "example-org/core-sme": ["me", "unmapped"] },
  };
  const [a] = buildPlan({
    prs: [smeAsk[0]],
    history: [],
    config,
    owners: alone,
    now: NOW,
  }).actions;
  assert.deepEqual(
    [a.kind, a.reason],
    ["skip", "nobody in example-org/core-sme to ask"],
  );
});

test("grouped channel: a pull request that touches both teams goes to the strict one, and one with no owned file to the last group", () => {
  const both = pr(7, "Both", [
    "packages/kit/src/a.ts",
    "packages/lint-config/x.js",
  ]);
  const none = pr(8, "None", ["docs/readme.md", "tools/a.js"]);
  assert.deepEqual(
    [both, none].map((p) => groupOf(p, layout, owners)),
    [0, 1],
  );
});

test("grouped channel: without a code owner requirement every pull request needs only the general approval", () => {
  const off = {
    ...owners,
    repos: { "example-org/web": { codeowners, requireCodeOwners: false } },
  };
  const sends = buildPlan({
    prs: [...smeAsk, ...coreAsk],
    history: [],
    config,
    owners: off,
    now: NOW,
  }).actions;
  assert.equal(sends.length, 1);
  assert.equal(
    sends[0].args.message,
    [SME_POST.split("\n").slice(0, 5), CORE_POST.split("\n")].flat().join("\n"),
  );
});

test("grouped channel: missing file list or owner data skips that pull request instead of guessing a group", () => {
  const [a, b] = run([{ ...smeAsk[0], files: undefined }, coreAsk[0]]).actions;
  assert.deepEqual([a.kind, a.pr, a.reason], ["skip", "example-org/web#1435", "no file list or code owner data, so it cannot be grouped"]);
  assert.equal(b.kind, "send");
  const bare = buildPlan({ prs: [smeAsk[0]], history: [], config, now: NOW }).actions;
  assert.match(bare[0].reason, /cannot be grouped/);
});

test("grouped channel: one post per author in a group that asks people, so nobody is asked to review their own pull request", () => {
  const theirs = { ...smeAsk[1], author: "sme-a" };
  const sends = run([smeAsk[0], theirs]).actions;
  assert.equal(sends.length, 2);
  assert.match(sends[0].args.message, /\n<@U1> or <@U2>, these need/);
  assert.match(sends[1].args.message, /\n<@U1>, these need/);
});

test("grouped channel: never pings twice, and a follow-up stays in the thread of its stack", () => {
  const asked = [
    {
      ts: sec("2030-01-12T12:00:00Z"),
      user: "UME",
      text: `${link(1435)}: Lint everything in CI when no diff base is set`,
    },
  ];
  assert.match(run([smeAsk[0]], asked).actions[0].reason, /nothing changed/);
  const child = { ...smeAsk[1], baseBranch: "feat/1435", parent: 1435 };
  const [a] = run([child], asked).actions;
  assert.equal(a.args.thread_ts, asked[0].ts);
  assert.match(a.args.message, /\n<@U1> or <@U2>, these need your blessing/);
});

test("a channel without layouts keeps the plain format and its SME follow-up", () => {
  const requested = { ...smeAsk[0], reviewRequests: [{ login: "sme-a" }] };
  const actions = run([requested, smeAsk[1]], [], plain).actions;
  assert.equal(
    actions[0].args.message,
    `- ${link(1435)}: Lint everything in CI when no diff base is set\n- ${link(1432)}: Scan the PR diff line by line and fail when git diff fails`,
  );
  assert.equal(actions[1].args.message, `<@U2>, ${link(1435)} needs SME`);
  assert.equal(actions[1].threadTsFrom, actions[0].id);
  assert.equal(actions.length, 2);
});

test("a layout on one channel leaves another channel plain", () => {
  const two = {
    ...config,
    channels: { "example-org/api": "C2" },
    layouts: { C2: layout },
  };
  const actions = run([smeAsk[0]], { C1: [], C2: [] }, two).actions;
  assert.equal(
    actions[0].args.message,
    `${link(1435)}: Lint everything in CI when no diff base is set`,
  );
});

test("CODEOWNERS: the last matching line wins, a line with no owner clears, patterns anchor like git", () => {
  const rules = parseCodeowners(codeowners);
  const own = (p) => ownersOf(rules, p);
  assert.deepEqual(own("README.txt"), []);
  assert.deepEqual(own("packages/kit/package.json"), ["example-org/core"]);
  assert.deepEqual(own("packages/config-lint/package.json"), []);
  assert.deepEqual(own("packages/kit/src/a/b.ts"), ["example-org/core"]);
  assert.deepEqual(own("packages/kit/src/a/b.test.ts"), []);
  assert.deepEqual(own("packages/kit/src/stories/x.tsx"), []);
  assert.deepEqual(own("packages/kit/preset/recipes/button.ts"), []);
  assert.deepEqual(own("packages/kit/preset/recipes/modal.ts"), [
    "example-org/core",
  ]);
  assert.deepEqual(own(".github/instructions/x.md"), ["example-org/core-sme"]);
  assert.deepEqual(own("docs/.github/x.js"), ["example-org/core-sme"]); // no slash but the last: matches at any depth
  assert.deepEqual(own("packages/lint-config/rules/a.js"), [
    "example-org/core-sme",
  ]);
});

test("CODEOWNERS: a pattern ending in a wildcard covers one folder level, a folder name covers everything under it", () => {
  const rules = parseCodeowners("/docs/* @o/one\n/src @o/two\n");
  assert.deepEqual(ownersOf(rules, "docs/a.txt"), ["o/one"]);
  assert.deepEqual(ownersOf(rules, "docs/deep/a.txt"), []);
  assert.deepEqual(ownersOf(rules, "src/deep/a.txt"), ["o/two"]);
});

test("CODEOWNERS: team names match whatever their case", () => {
  const rules = parseCodeowners("* @Example-Org/Core-SME\n");
  assert.deepEqual(ownersOf(rules, "a.txt"), ["example-org/core-sme"]);
});

test("CODEOWNERS: wildcards and a comment after the owners", () => {
  const rules = parseCodeowners(
    "/a/**/z.js @o/one # trailing note\n/b/*.js @o/two\ndocs/** @o/three\n",
  );
  assert.deepEqual(ownersOf(rules, "a/x/y/z.js"), ["o/one"]);
  assert.deepEqual(ownersOf(rules, "a/z.js"), ["o/one"]);
  assert.deepEqual(ownersOf(rules, "b/q.js"), ["o/two"]);
  assert.deepEqual(ownersOf(rules, "b/c/q.js"), []);
  assert.deepEqual(ownersOf(rules, "docs/x/y.md"), ["o/three"]);
});

test("the script reads pull request and owner data from files and previews both posts", () => {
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
      file("p.json", [...smeAsk, ...coreAsk]),
      "--owners-data",
      file("o.json", owners),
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
    [SME_POST, CORE_POST],
  );
  assert.match(out, /send {2}C1 top-level/);
  assert.throws(
    () =>
      execFileSync(
        "node",
        [
          script,
          "--config",
          file("bad.json", {
            ...config,
            layouts: { C1: { groups: [{ team: "noslash" }] } },
          }),
          "--history",
          file("h2.json", []),
        ],
        { stdio: "pipe" },
      ),
    /layouts\.C1 needs/,
  );
});
