import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../skills/babysit-sweep/scripts/decide.mjs";
import { gate } from "../skills/babysit-sweep/scripts/gate.mjs";

// One golden snapshot per finding in references/rules.md, each with the exact actions expected.
const ok = (name, extra = {}) => ({ name, bucket: "pass", required: true, url: `https://github.com/example-org/web/actions/runs/7/job/${name.length}`, ...extra });
const red = (name, extra = {}) => ok(name, { bucket: "fail", ...extra });
const pr = (number, extra = {}) => ({
  repo: "example-org/web", number, title: "t", url: `https://host.example/${number}`, draft: false, branch: `b${number}`, base: "main",
  headSha: `sha${number}`, stackParent: null, reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED", mergeable: "MERGEABLE",
  author: "me", checks: [ok("build")], threads: [], verdict: "waiting-review", ...extra,
});
const keys = (actions) => actions.map((a) => [a.key, a.lane]);
const done = (key, result = "done") => {
  const [, pr, headSha, kind, fingerprint] = /^(.*)@([^:]+):([^:]+)(?::(.*))?$/.exec(key);
  return { at: "T", key, pr, headSha, kind, ...(fingerprint ? { fingerprint } : {}), result };
};

test("a stale merge commit: the base moved, so the script merges it in", () => {
  assert.deepEqual(keys(decide([pr(1, { verdict: "behind", mergeStateStatus: "BEHIND" })])), [["example-org/web#1@sha1:update-branch", "script"]]);
});

test("runs held for approval get a rerun of the held runs, never a clean row", () => {
  const row = pr(1, { verdict: "ci-held", checks: [] });
  assert.deepEqual(keys(decide([row])), [["example-org/web#1@sha1:rerun-held", "script"]]);
  assert.deepEqual(decide([row], [done("example-org/web#1@sha1:rerun-held", "failed")]).map((a) => a.kind), ["review"]);
});

test("a flaky failure a signature names is rerun once per head, then goes to a model with its cause", () => {
  const signature = { match: "flaky", cause: "a timing test", remedy: "rerun it", action: "rerun-failed" };
  const row = pr(1, { verdict: "ci-failing", checks: [red("unit", { signature, url: "https://github.com/example-org/web/actions/runs/42/job/9" })] });
  const [first] = decide([row]);
  assert.deepEqual(first, { pr: "example-org/web#1", headSha: "sha1", lane: "script", kind: "rerun-failed", why: "a timing test", key: "example-org/web#1@sha1:rerun-failed", checks: ["unit"], urls: ["https://github.com/example-org/web/actions/runs/42/job/9"] });
  const [second] = decide([row], [done(first.key)]);
  assert.equal(second.kind, "fix-ci");
  assert.equal(second.why, "unit: a timing test; rerun it");
});

test("one cause failing three pull requests on one base is fixed once upstream and the rest wait", () => {
  const rows = [3, 1, 2].map((n) => pr(n, { verdict: "ci-failing", checks: [red("e2e", { fingerprint: "abc" })] }));
  assert.deepEqual(keys(decide(rows)), [
    ["example-org/web#3@sha3:held-by-upstream:abc", "owner"],
    ["example-org/web#1@sha1:fix-upstream:abc", "model"],
    ["example-org/web#2@sha2:held-by-upstream:abc", "owner"],
  ]);
  const twoAndOther = [pr(1, rows[1]), pr(2, rows[2]), pr(3, { ...rows[0], base: "release" })];
  assert.deepEqual(decide(twoAndOther).map((a) => a.kind), ["fix-ci", "fix-ci", "fix-ci"]);
});

test("every check counts as red unless ignored, and an ignored one waits on the owner", () => {
  const row = pr(1, { verdict: "ci-failing", checks: [red("optional", { required: false }), red("UI Review"), ok("UI Tests", { bucket: "pending" })] });
  const config = { ignoreChecks: ["UI Review", "UI Tests"] };
  assert.deepEqual(decide([row], [], config).map((a) => [a.kind, a.checks]), [["fix-ci", ["optional"]], ["accept-visual", ["UI Review", "UI Tests"]]]);
  assert.deepEqual(decide([row], [], { ...config, checks: "required" }).map((a) => a.kind), ["accept-visual"]);
});

test("a stack is never updated pull request by pull request; its root gets one restack", () => {
  const rows = [pr(2, { stackParent: 1, verdict: "behind", mergeStateStatus: "BEHIND" }), pr(1, { verdict: "behind", mergeStateStatus: "BEHIND" }), pr(3, { stackParent: 2, verdict: "conflict", mergeable: "CONFLICTING" })];
  assert.deepEqual(decide(rows).filter((a) => a.lane !== "owner").map((a) => a.key), ["example-org/web#1@sha1:restack"]);
  const childOnly = [pr(1), pr(2, { stackParent: 1, verdict: "behind", mergeStateStatus: "BEHIND" })];
  assert.deepEqual(keys(decide(childOnly)), [["example-org/web#1@sha1:restack", "model"], ["example-org/web#2@sha2:review", "owner"]]);
});

test("a conflict on a draft goes to the owner; on a ready pull request the script merges, then a model resolves", () => {
  assert.deepEqual(keys(decide([pr(1, { draft: true, verdict: "conflict", mergeable: "CONFLICTING" })])), [["example-org/web#1@sha1:draft-conflict", "owner"]]);
  const ready = pr(2, { verdict: "conflict", mergeable: "CONFLICTING" });
  assert.deepEqual(keys(decide([ready])), [["example-org/web#2@sha2:update-branch", "script"]]);
  assert.deepEqual(keys(decide([ready], [done("example-org/web#2@sha2:update-branch", "failed")])), [["example-org/web#2@sha2:resolve-conflict", "model"]]);
});

test("threads that are outdated or that the author answered last need nothing; the rest get one answer", () => {
  const threads = [
    { path: "a.js", outdated: true, firstAuthor: "bot", firstIsBot: true, lastAuthor: "bot" },
    { path: "b.js", outdated: false, firstAuthor: "rev", firstIsBot: false, lastAuthor: "me" },
  ];
  assert.deepEqual(decide([pr(1, { threads, verdict: "comments" })]).map((a) => a.kind), ["review"]);
  const open = [...threads, { path: "c.js", outdated: false, firstAuthor: "rev", firstIsBot: false, lastAuthor: "rev" }];
  assert.deepEqual(keys(decide([pr(1, { threads: open, verdict: "comments" })])), [["example-org/web#1@sha1:answer-threads", "model"]]);
});

test("an approved pull request that is behind goes to the owner, since a push dismisses the approval", () => {
  const [a] = decide([pr(1, { reviewDecision: "APPROVED", verdict: "behind", mergeStateStatus: "BEHIND" })]);
  assert.deepEqual([a.lane, a.kind], ["owner", "ready-or-merge"]);
  assert.match(a.why, /dismisses the approval/);
});

test("an action whose key the ledger marks done is not repeated", () => {
  const row = pr(1, { verdict: "behind", mergeStateStatus: "BEHIND" });
  assert.deepEqual(decide([row], [done("example-org/web#1@sha1:update-branch")]), []);
  assert.equal(decide([row], [done("example-org/web#1@sha1:update-branch", "skipped-moved")]).length, 1);
});

test("a fix tried at three heads stops and goes to the owner as stuck", () => {
  const row = pr(1, { headSha: "d", verdict: "ci-failing", checks: [red("build")] });
  const ledger = ["a", "b", "c"].map((sha) => done(`example-org/web#1@${sha}:fix-ci`, sha === "b" ? "failed" : "done"));
  assert.deepEqual(keys(decide([row], ledger.slice(0, 2))), [["example-org/web#1@d:fix-ci", "model"]]);
  assert.deepEqual(keys(decide([row], ledger)), [["example-org/web#1@d:stuck", "owner"]]);
  const behind = pr(1, { headSha: "d", verdict: "behind", mergeStateStatus: "BEHIND" });
  assert.equal(decide([behind], ["a", "b", "c"].map((sha) => done(`example-org/web#1@${sha}:update-branch`)))[0].kind, "update-branch");
});

test("a configured visual check gets one approval comment per head, and the owner when the script declined", () => {
  const config = { approvals: [{ repo: "example-org/web", check: "visual", comment: "/approve", snapshot: "Snapshot: (\\S+?)--", paths: "src/" }] };
  const row = pr(1, { verdict: "ci-failing", checks: [red("visual")] });
  assert.deepEqual(keys(decide([row], [], config)), [["example-org/web#1@sha1:approve-expected", "script"]]);
  assert.deepEqual(keys(decide([row], [done("example-org/web#1@sha1:approve-expected", "failed")], config)), [["example-org/web#1@sha1:accept-visual", "owner"]]);
});

test("owner rows: review when one is required, ready-or-merge when approved and green, host-blocked otherwise", () => {
  const rows = [pr(1), pr(2, { reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" }), pr(3, { reviewDecision: "APPROVED" }), pr(4, { reviewDecision: null, mergeStateStatus: "CLEAN" })];
  assert.deepEqual(decide(rows).map((a) => [a.pr.split("#")[1], a.kind]), [["1", "review"], ["2", "ready-or-merge"], ["3", "host-blocked"]]);
});

test("gate wakes the run for work or a changed owner list, and lets it sleep otherwise", () => {
  const quiet = { prs: [pr(1)] };
  assert.equal(gate(quiet, { previousOwner: ["example-org/web#1:review"] }).code, 1);
  assert.equal(gate(quiet, { previousOwner: [] }).code, 0);
  assert.deepEqual(gate(quiet).owner, ["example-org/web#1:review"]);
  assert.equal(gate({ prs: [pr(1, { verdict: "behind", mergeStateStatus: "BEHIND" })] }, { previousOwner: [] }).code, 0);
});

test("a green draft waits on its owner to mark it ready", () => {
  assert.deepEqual(decide([pr(70, { draft: true })]).map((a) => [a.kind, a.lane]), [["ready-or-merge", "owner"]]);
});

test("a model action that failed at this head goes to the owner until the head moves", () => {
  const failing = pr(71, { verdict: "ci-failing", checks: [red("build")] });
  const [first] = decide([failing]);
  assert.equal(first.kind, "fix-ci");
  const ledger = [done(first.key, "failed")];
  assert.deepEqual(decide([failing], ledger).map((a) => a.kind), ["stuck"]);
  assert.deepEqual(decide([{ ...failing, headSha: "newhead" }], ledger).map((a) => a.kind), ["fix-ci"]);
});

test("a pull request with no checks at all is never called green", () => {
  assert.deepEqual(decide([pr(72, { draft: true, checks: [], mergeable: "UNKNOWN", verdict: "unknown" })]), []);
});
