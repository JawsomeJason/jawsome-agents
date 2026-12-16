import assert from "node:assert/strict";
import { test } from "node:test";
import { act, unexplained } from "../skills/babysit-sweep/scripts/act.mjs";

const action = (kind, extra = {}) => ({ pr: "example-org/web#7", headSha: "aaa", lane: "script", kind, why: "w", key: `example-org/web#7@aaa:${kind}`, ...extra });
const fakeGh = (replies = {}) => {
  const calls = [];
  const read = (args) => {
    calls.push(["read", ...args]);
    const hit = Object.entries(replies).find(([k]) => args.join(" ").includes(k));
    return hit ? hit[1] : "";
  };
  const write = (args) => calls.push(["write", ...args]);
  return { read, write, calls };
};
const now = () => "T";

test("two sessions on one branch: a head that moved since the sweep is skipped, never written", () => {
  const gh = fakeGh({ "pulls/7 --jq .head.sha": "bbb" });
  const out = act([action("update-branch")], { ...gh, now });
  assert.deepEqual(out, [{ at: "T", key: "example-org/web#7@aaa:update-branch", pr: "example-org/web#7", headSha: "aaa", kind: "update-branch", result: "skipped-moved", detail: "head is bbb" }]);
  assert.equal(gh.calls.filter((c) => c[0] === "write").length, 0);
});

test("only script actions run, each records done, and a dry run writes nothing", () => {
  const gh = fakeGh({ "pulls/7 --jq .head.sha": "aaa" });
  const actions = [action("update-branch"), action("fix-ci", { lane: "model" }), action("rerun-failed", { urls: ["https://github.com/example-org/web/actions/runs/42/job/1"] })];
  assert.deepEqual(act(actions, { ...gh, now }).map((e) => [e.kind, e.result]), [["update-branch", "done"], ["rerun-failed", "done"]]);
  assert.deepEqual(gh.calls.filter((c) => c[0] === "write").map((c) => c.slice(1, 4)), [["pr", "update-branch", "7"], ["run", "rerun", "42"]]);
  const dry = fakeGh({ "pulls/7 --jq .head.sha": "aaa" });
  act(actions, { ...dry, now, dryRun: true });
  assert.equal(dry.calls.filter((c) => c[0] === "write").length, 0);
});

test("rerun-held confirms the held runs before it reruns them", () => {
  const none = fakeGh({ "pulls/7 --jq .head.sha": "aaa" });
  assert.deepEqual(act([action("rerun-held")], { ...none, now }).map((e) => [e.result, e.detail]), [["failed", "no workflow run is held at this head"]]);
  const two = fakeGh({ "pulls/7 --jq .head.sha": "aaa", "status=action_required": "11\n12" });
  assert.equal(act([action("rerun-held")], { ...two, now })[0].result, "done");
  assert.deepEqual(two.calls.filter((c) => c[0] === "write").map((c) => c[3]), ["11", "12"]);
});

const approval = { repo: "example-org/web", check: "visual", comment: "/approve", snapshot: "Snapshot: ([a-z0-9-]+?)--", paths: "packages/ui/" };
const log = "    Snapshot: features-stash-stashdialog--kitchen-sink.png\n    Snapshot: features-guidedcashierdialog-withdrawinput--kitchen-sink.png";

test("a failing snapshot counts as expected only when a file the pull request changed explains it", () => {
  const files = ["packages/ui/src/features/stash/StashDialog/StashDialog.tsx", "packages/ui/src/features/guided-cashier-dialog/WithdrawInput.tsx", "apps/x/features/other.tsx"];
  assert.deepEqual(unexplained(log, files, approval), []);
  assert.deepEqual(unexplained(log, files.slice(0, 1), approval), ["features-guidedcashierdialog-withdrawinput"]);
  assert.deepEqual(unexplained("no names here", files, approval), ["no snapshot names found in the log"]);
});

test("approve-expected posts the comment only when every snapshot is explained", () => {
  const run = (files) => {
    const gh = fakeGh({ "pulls/7 --jq .head.sha": "aaa", "pulls/7/files": files });
    const [entry] = act([action("approve-expected", { checks: ["visual"], urls: ["https://github.com/example-org/web/actions/runs/1/job/2"] })], { ...gh, now, config: { approvals: [approval] }, readLog: () => log });
    return [entry.result, gh.calls.filter((c) => c[0] === "write").map((c) => c.at(-1))];
  };
  assert.deepEqual(run("packages/ui/src/features/stash/StashDialog/StashDialog.tsx\npackages/ui/src/features/guided-cashier-dialog/WithdrawInput.tsx"), ["done", ["/approve"]]);
  assert.deepEqual(run("packages/ui/src/features/stash/StashDialog/StashDialog.tsx"), ["failed", []]);
});
