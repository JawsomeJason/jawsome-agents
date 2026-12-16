import assert from "node:assert/strict";
import { test } from "node:test";
import { changes, needsOf, ordered, render } from "../skills/babysit-sweep/scripts/table.mjs";
import { fingerprint, triage, triageSnapshot } from "../skills/babysit-sweep/scripts/triage.mjs";

const row = (number, verdict, extra = {}) => ({ repo: "example-org/web", number, title: "t", url: `https://host.example/${number}`, draft: false, stackParent: null, reviewDecision: "REVIEW_REQUIRED", unresolvedThreads: 0, failingChecks: [], verdict, ...extra });

test("needsOf names who acts and what", () => {
  assert.deepEqual(needsOf(row(1, "ci-failing", { failingChecks: [{ name: "build" }, { name: "lint" }] })), { who: "bot", what: "fix build, lint" });
  assert.equal(needsOf(row(2, "comments", { unresolvedThreads: 1 })).what, "answer 1 unresolved thread");
  assert.equal(needsOf(row(3, "comments", { unresolvedThreads: 2, reviewDecision: "CHANGES_REQUESTED" })).what, "answer 2 unresolved threads and the requested changes");
  assert.deepEqual(needsOf(row(4, "clean", { reviewDecision: "APPROVED" })), { who: "owner", what: "mark ready or merge" });
  assert.deepEqual(needsOf(row(5, "clean", { reviewDecision: "APPROVED", draft: true })), { who: "owner", what: "mark ready" });
  assert.equal(needsOf(row(6, "waiting-review")).who, "reviewer");
});

test("ordered puts a stack parent before its child", () => {
  const rows = [row(2, "clean", { stackParent: 1 }), row(1, "clean"), row(3, "clean")];
  assert.deepEqual(ordered(rows).map((r) => r.number), [1, 2, 3]);
});

test("changes reports new, changed and gone", () => {
  const lines = changes({ "example-org/web#1": "ci-failing", "example-org/web#9": "clean", "example-org/web#2": "clean" }, [row(1, "clean"), row(2, "clean"), row(3, "conflict")]);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^changed: .*#1.* went from ci-failing to clean$/);
  assert.match(lines[1], /^new: .*#3.* is conflict$/);
  assert.match(lines[2], /^gone: example-org\/web#9/);
});

test("render prints one row per pull request and the changes", () => {
  const text = render([row(1, "conflict")], { "example-org/web#1": "clean" });
  assert.match(text, /\| \[example-org\/web#1\]\(https:\/\/host\.example\/1\) \| ready \| conflict \| bot \|/);
  assert.match(text, /## Since the last sweep/);
});

test("triage keeps the first error lines and the known causes", () => {
  const log = ["2000-01-01T00:00:00Z build started", "2000-01-01T00:00:01Z Error: tool does not support this host", "2000-01-01T00:00:02Z ##[error]Process completed with exit code 1."].join("\n");
  const out = triage("https://host.example/job", { read: () => log, signatures: [{ match: "does not support this host", cause: "host image", remedy: "bring the base branch in" }, { match: "never seen", cause: "x", remedy: "y" }] });
  assert.deepEqual(out.known, [{ cause: "host image", remedy: "bring the base branch in" }]);
  assert.equal(out.errors.length, 2);
  assert.equal(out.errors[0], "Error: tool does not support this host");
});

test("triage fingerprints the first real error, the same across runs, paths, times and hashes", () => {
  const log = (dir, sha) => ["2000-01-01T00:00:00Z start", `2000-01-01T00:00:01Z Error: ${dir}/src/a.ts:12:3 module ${sha} not found`, "2000-01-01T00:00:02Z ##[error]Process completed with exit code 1."].join("\n");
  const a = triage("u", { read: () => log("/srv/one/work", "deadbeef1") });
  const b = triage("u", { read: () => log("/tmp/two", "cafef00d2") });
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, triage("u", { read: () => "Error: something else" }).fingerprint);
  assert.equal(fingerprint("##[error]Process completed with exit code 1."), fingerprint("Process completed with exit code 2."));
});

test("triageSnapshot reads each failing counted check's log once and keeps the result by job", () => {
  const snapshot = () => ({ prs: [{ checks: [
    { name: "build", bucket: "fail", url: "https://github.com/example-org/web/actions/runs/1/job/11" },
    { name: "UI Review", bucket: "fail", url: "https://github.com/example-org/web/actions/runs/1/job/12" },
    { name: "lint", bucket: "pass", url: "https://github.com/example-org/web/actions/runs/1/job/13" },
  ] }] });
  const reads = [];
  const read = (url) => (reads.push(url), "Error: flaky timeout");
  const config = { ignoreChecks: ["UI Review"], signatures: [{ match: "flaky", cause: "c", remedy: "r", action: "rerun-failed" }] };
  const out = triageSnapshot(snapshot(), { config, read });
  assert.deepEqual(reads, ["https://github.com/example-org/web/actions/runs/1/job/11"]);
  assert.equal(out.prs[0].checks[0].signature.action, "rerun-failed");
  assert.ok(out.prs[0].checks[0].fingerprint);
  assert.equal(out.prs[0].checks[1].fingerprint, undefined);
});

test("render shows each pull request's lane and action once actions are given", () => {
  const r = row(1, "behind", { headSha: "s" });
  const actions = [{ pr: "example-org/web#1", headSha: "s", lane: "script", kind: "update-branch", why: "the base moved | merge it in", key: "k" }];
  const text = render([r], {}, actions, [{ pr: "example-org/web#1", headSha: "s", kind: "rerun-held", result: "failed" }]);
  assert.match(text, /\| behind \| script \| update-branch: the base moved \\\| merge it in \(at this head: rerun-held failed\) \|/);
});
