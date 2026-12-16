import assert from "node:assert/strict";
import { test } from "node:test";
import { catchup } from "../skills/babysit-sweep/scripts/catchup.mjs";
import { changes, needsOf, ordered, render } from "../skills/babysit-sweep/scripts/table.mjs";
import { triage } from "../skills/babysit-sweep/scripts/triage.mjs";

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

test("catchup updates in stack order, stops a stack at a conflict and spares approved pull requests", () => {
  const rows = [
    row(2, "behind", { stackParent: 1 }),
    row(1, "conflict"),
    row(3, "behind", { reviewDecision: "APPROVED" }),
    row(4, "ci-failing"),
  ];
  const calls = [];
  const run = (r) => {
    calls.push(r.number);
    return r.number === 1 ? { ok: false, reason: "conflicts" } : { ok: true };
  };
  const out = catchup(rows, { run });
  assert.deepEqual(calls, [1]);
  assert.deepEqual(out.map((o) => [o.pr.split("#")[1], o.action]), [["1", "needs a person"], ["2", "skipped"], ["3", "skipped"]]);
  assert.deepEqual(catchup(rows, { dryRun: true, approved: true }).map((o) => o.action), ["would update", "would update", "would update"]);
});
