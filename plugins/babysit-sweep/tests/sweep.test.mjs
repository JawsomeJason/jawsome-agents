import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LIST_PAGE, PAGE, changeKey, lastRunPerName, parseRef, sweep, verdictOf } from "../skills/babysit-sweep/scripts/sweep.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/search.json", import.meta.url), "utf8")).data.search;
const REPOS = ["example-org/web"];

const check = (name, extra = {}) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: `https://ci.example/${name}`, isRequired: true, ...extra });
const CONTEXTS = {
  PR_101: [check("build")],
  PR_102: [check("build")],
  PR_103: [check("build", { conclusion: "FAILURE" }), check("optional", { conclusion: "FAILURE", isRequired: false }), check("lint")],
  PR_104: [check("build"), check("lint")],
  PR_105: [check("build")],
  PR_106: [check("build")],
  PR_107: [check("build", { status: "IN_PROGRESS", conclusion: null })],
};

const listed = (n, rollups) => ({ id: n.id, number: n.number, repository: { nameWithOwner: n.repository.nameWithOwner }, isDraft: n.isDraft, updatedAt: n.updatedAt ?? "t0", headRefOid: n.headRefOid, mergeable: n.mergeable, mergeStateStatus: n.mergeStateStatus, reviewDecision: n.reviewDecision, commits: { nodes: [{ commit: { statusCheckRollup: { state: rollups[n.id] ?? "SUCCESS" } } }] } });

function fakeClient({ nodes = fixture.nodes, contexts = CONTEXTS, parents = { "release/1": 90 }, threads = {}, overflow = {}, rollups = {}, remaining = 4000, cost = 1 } = {}) {
  const client = { calls: 0, queries: [] };
  const ids = (query) => [...query.matchAll(/a\d+:node\(id:"([^"]*)"/g)].map((m) => m[1]);
  client.graphql = (query, vars = {}) => {
    client.calls++;
    client.queries.push({ query, vars });
    return { ...answer(query, vars), rateLimit: { cost, remaining, resetAt: "2000-01-01T01:00:00Z" } };
  };
  const answer = (query, vars) => {
    if (query.includes("search(")) {
      const size = Number(/first:(\d+)/.exec(query)[1]);
      const start = vars.after ? Number(vars.after) : 0;
      const end = start + size;
      return { search: { pageInfo: { hasNextPage: end < nodes.length, endCursor: String(end) }, nodes: nodes.slice(start, end).map((n) => listed(n, rollups)) } };
    }
    if (query.includes("isRequired")) {
      const parts = query.split(/(?=a\d+:node\()/).slice(1);
      return Object.fromEntries(parts.map((part, k) => {
        const id = /id:"([^"]*)"/.exec(part)[1];
        const continued = part.includes('after:"');
        const list = continued ? overflow[id] : contexts[id];
        const pageInfo = { hasNextPage: !continued && Boolean(overflow[id]), endCursor: "next" };
        return [`a${k}`, { commits: { nodes: [{ commit: { statusCheckRollup: list ? { contexts: { pageInfo, nodes: list } } : null } }] } }];
      }));
    }
    if (query.includes("pullRequest(number:")) {
      return Object.fromEntries([...query.matchAll(/r(\d+):repository[^]*?pullRequest\(number:(\d+)\)/g)].map((m) => [`r${m[1]}`, { pullRequest: nodes.find((n) => n.number === Number(m[2])) ?? { ...fixture.nodes[4], id: `PR_${m[2]}`, number: Number(m[2]) } }]));
    }
    if (query.includes("comments(first")) {
      const parts = query.split(/(?=a\d+:node\()/).slice(1);
      return Object.fromEntries(parts.map((part, k) => {
        const id = /id:"([^"]*)"/.exec(part)[1];
        const all = threads[id] ?? [];
        const continued = part.includes('after:"');
        return [`a${k}`, { reviewThreads: { pageInfo: { hasNextPage: !continued && all.length > 1, endCursor: "next" }, nodes: continued ? all.slice(1) : all.slice(0, 1) } }];
      }));
    }
    if (query.includes("pullRequests(headRefName")) {
      return Object.fromEntries([...query.matchAll(/p(\d+):repository[^]*?headRefName:"([^"]*)"/g)].map((m) => [`p${m[1]}`, { pullRequests: { nodes: parents[m[2]] ? [{ number: parents[m[2]] }] : [] } }]));
    }
    throw new Error(`unexpected query ${query}`);
  };
  return client;
}

const clone = (n, i) => ({ ...fixture.nodes[4], id: `PR_${n}_${i}`, number: n + i, headRefName: `feat/x${i}` });

test("one verdict per pull request, in babysit order", () => {
  const { prs } = sweep({ repos: REPOS, client: fakeClient() });
  assert.deepEqual(
    prs.map((p) => [p.number, p.verdict, p.stackParent]),
    [[101, "conflict", null], [102, "comments", 101], [103, "ci-failing", null], [104, "waiting-review", null], [105, "clean", null], [106, "waiting-review", 90], [107, "ci-pending", null]],
  );
});

test("every failing check counts unless the config narrows it to required ones or ignores it", () => {
  const all = sweep({ repos: REPOS, client: fakeClient() }).prs.find((p) => p.number === 103);
  assert.deepEqual(all.failingChecks.map((c) => c.name), ["build", "optional"]);
  assert.deepEqual(all.checks.map((c) => [c.name, c.required]), [["build", true], ["optional", false], ["lint", true]]);
  const required = sweep({ repos: REPOS, config: { checks: "required" }, client: fakeClient() }).prs.find((p) => p.number === 103);
  assert.deepEqual(required.failingChecks, [{ name: "build", url: "https://ci.example/build" }]);
  const ignored = sweep({ repos: REPOS, config: { ignoreChecks: ["build", "optional"] }, client: fakeClient() }).prs.find((p) => p.number === 103);
  assert.equal(ignored.verdict, "waiting-review");
  const { prs } = sweep({ repos: REPOS, client: fakeClient() });
  assert.equal(prs.find((p) => p.number === 107).pendingChecks, 1);
  assert.equal(prs.find((p) => p.number === 102).unresolvedThreads, 1);
});

test("a sweep of any size up to one page costs the same three calls (list, read, checks), and one more when a base is not the default branch", () => {
  const counts = [3, 7, PAGE].map((n) => sweep({ repos: REPOS, client: fakeClient({ nodes: Array.from({ length: n }, (_, i) => clone(200, i)) }) }).calls);
  assert.deepEqual(counts, [3, 3, 3]);
  assert.equal(sweep({ repos: REPOS, client: fakeClient() }).calls, 4);
});

test("beyond one page of full reads the cost grows by two calls per page, never per pull request", () => {
  const n = PAGE * 3 + 1;
  const { calls, prs } = sweep({ repos: REPOS, client: fakeClient({ nodes: Array.from({ length: n }, (_, i) => clone(300, i)) }) });
  assert.equal(prs.length, n);
  assert.equal(calls, Math.ceil(n / LIST_PAGE) + 2 * Math.ceil(n / PAGE));
});

test("drafts are left out of the search unless asked for", () => {
  const plain = fakeClient();
  sweep({ repos: REPOS, client: plain });
  assert.equal(plain.queries[0].vars.q, "is:pr is:open draft:false author:@me repo:example-org/web");
  const all = fakeClient();
  sweep({ repos: REPOS, drafts: true, author: "someone", client: all });
  assert.equal(all.queries[0].vars.q, "is:pr is:open author:someone repo:example-org/web");
});

test("a required check list longer than one page is read to the end", () => {
  const client = fakeClient({ overflow: { PR_105: [check("late", { conclusion: "FAILURE" })] } });
  const { prs, calls } = sweep({ repos: REPOS, client });
  assert.equal(prs.find((p) => p.number === 105).verdict, "ci-failing");
  assert.equal(calls, 5);
});

test("drill reads the unresolved thread bodies of every commenting pull request, one call per page of threads", () => {
  const threads = { PR_102: [{ isResolved: true, path: "b.js", line: 1, comments: { nodes: [] } }, { isResolved: false, path: "a.js", line: 3, comments: { nodes: [{ author: { login: "rev" }, body: "rename this" }] } }] };
  const plain = sweep({ repos: REPOS, client: fakeClient({ threads }) });
  const drilled = sweep({ repos: REPOS, drill: true, client: fakeClient({ threads }) });
  assert.equal(drilled.calls, plain.calls + 2);
  assert.deepEqual(drilled.prs.find((p) => p.number === 102).threads, [{ path: "a.js", outdated: false, firstAuthor: null, firstIsBot: false, lastAuthor: null, line: 3, comments: [{ author: "rev", body: "rename this" }] }]);
  assert.deepEqual(drilled.prs.find((p) => p.number === 101).threads, []);
});

test("verdictOf puts a conflict first and a missing review last", () => {
  const base = { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "REVIEW_REQUIRED", failingChecks: [], pendingChecks: 0, unresolvedThreads: 0 };
  assert.equal(verdictOf({ ...base, mergeStateStatus: "DIRTY", unresolvedThreads: 2, failingChecks: [1] }), "conflict");
  assert.equal(verdictOf({ ...base, mergeStateStatus: "BEHIND" }), "behind");
  assert.equal(verdictOf({ ...base, reviewDecision: "CHANGES_REQUESTED" }), "comments");
  assert.equal(verdictOf({ ...base, failingChecks: [1], pendingChecks: 1 }), "ci-failing");
  assert.equal(verdictOf({ ...base, reviewDecision: null }), "clean");
  assert.equal(verdictOf({ ...base, reviewDecision: "APPROVED", mergeable: "UNKNOWN" }), "unknown");
  assert.equal(verdictOf({ ...base, reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" }), "unknown");
});

test("named pull requests are read in pages too, and drafts among them are kept", () => {
  const refs = Array.from({ length: PAGE + 1 }, (_, i) => ({ repo: "example-org/web", number: 500 + i }));
  const { calls, prs } = sweep({ refs, client: fakeClient() });
  assert.equal(prs.length, PAGE + 1);
  assert.equal(calls, 2 * 2);
});

test("refs read as owner/repo#number or a pull request URL", () => {
  assert.deepEqual(parseRef("example-org/web#12"), { repo: "example-org/web", number: 12 });
  assert.deepEqual(parseRef("https://github.com/example-org/web/pull/12"), { repo: "example-org/web", number: 12 });
  assert.throws(() => parseRef("web#12"));
});

test("the script stops with a clear message when no repos are given", () => {
  const script = new URL("../skills/babysit-sweep/scripts/sweep.mjs", import.meta.url).pathname;
  assert.throws(
    () => execFileSync("node", [script], { env: { ...process.env, BABYSIT_SWEEP_CONFIG: "/nonexistent/none.json" }, stdio: "pipe" }),
    (e) => /no repos/.test(String(e.stderr)),
  );
});

test("a head with no checks while the repository's other pull requests have them is ci-held, never clean", () => {
  const { prs } = sweep({ repos: REPOS, client: fakeClient({ contexts: { ...CONTEXTS, PR_105: undefined } }) });
  assert.equal(prs.find((p) => p.number === 105).verdict, "ci-held");
  const alone = sweep({ repos: REPOS, client: fakeClient({ nodes: [fixture.nodes[4]], contexts: {} }) });
  assert.equal(alone.prs[0].verdict, "clean");
});

test("each unresolved thread carries whether it is outdated and who spoke first and last", () => {
  const node = { ...fixture.nodes[4], author: { login: "me" }, headRefOid: "abc", reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
    { isResolved: false, isOutdated: true, path: "a.js", first: { nodes: [{ author: { login: "bot", __typename: "Bot" } }] }, last: { nodes: [{ author: { login: "me" } }] } },
    { isResolved: true, isOutdated: false, path: "b.js", first: { nodes: [] }, last: { nodes: [] } },
  ] } };
  const [row] = sweep({ repos: REPOS, client: fakeClient({ nodes: [node] }) }).prs;
  assert.equal(row.author, "me");
  assert.equal(row.headSha, "abc");
  assert.deepEqual(row.threads, [{ path: "a.js", outdated: true, firstAuthor: "bot", firstIsBot: true, lastAuthor: "me" }]);
});

test("a check that ran twice counts once, by the run that started last", () => {
  const runs = [
    { name: "build", bucket: "fail", required: true, url: "old", at: "2000-01-01T00:00:01Z" },
    { name: "build", bucket: "pass", required: true, url: "new", at: "2000-01-01T00:00:05Z" },
    { name: "lint", bucket: "pass", required: false, url: null, at: "" },
  ];
  assert.deepEqual(lastRunPerName(runs), [
    { name: "build", bucket: "pass", required: true, url: "new" },
    { name: "lint", bucket: "pass", required: false, url: null },
  ]);
});

const fullReads = (client) => client.queries.filter((q) => q.query.includes("pullRequest(number:"));

test("a pull request unchanged since the previous snapshot is not read again, and keeps its triaged checks", () => {
  const first = sweep({ repos: REPOS, client: fakeClient() });
  const failing = first.prs.find((p) => p.number === 103);
  failing.checks[0].fingerprint = "abc123";
  const client = fakeClient();
  const next = sweep({ repos: REPOS, previous: first, client });
  assert.equal(next.reread, 0);
  assert.equal(fullReads(client).length, 0);
  assert.equal(client.queries.some((q) => q.query.includes("isRequired")), false);
  assert.equal(next.prs.find((p) => p.number === 103).checks[0].fingerprint, "abc123");
  assert.deepEqual(next.prs.map((p) => [p.number, p.verdict, p.stackParent]), first.prs.map((p) => [p.number, p.verdict, p.stackParent]));
  assert.ok(client.queries.every((q) => q.query.includes("rateLimit{cost remaining resetAt}")));
});

test("the listing selects scalars and the rollup state only", () => {
  const client = fakeClient();
  sweep({ repos: REPOS, client });
  const { query } = client.queries[0];
  assert.match(query, new RegExp(`first:${LIST_PAGE}`));
  assert.doesNotMatch(query, /reviewThreads|contexts/);
  assert.match(query, /statusCheckRollup\{state\}/);
});

test("a changed head, a changed rollup state and a new pull request are each read again", () => {
  const first = sweep({ repos: REPOS, client: fakeClient() });
  const moved = fixture.nodes.map((n) => (n.number === 104 ? { ...n, headRefOid: "new-head" } : n));
  const head = fakeClient({ nodes: moved });
  assert.equal(sweep({ repos: REPOS, previous: first, client: head }).reread, 1);
  assert.match(fullReads(head)[0].query, /pullRequest\(number:104\)/);
  const rollup = fakeClient({ rollups: { PR_105: "FAILURE" } });
  const r = sweep({ repos: REPOS, previous: first, client: rollup });
  assert.equal(r.reread, 1);
  assert.match(fullReads(rollup)[0].query, /pullRequest\(number:105\)/);
  const added = fakeClient({ nodes: [...fixture.nodes, { ...fixture.nodes[4], id: "PR_999", number: 999 }] });
  const a = sweep({ repos: REPOS, previous: first, client: added });
  assert.equal(a.reread, 1);
  assert.match(fullReads(added)[0].query, /pullRequest\(number:999\)/);
  assert.equal(a.prs.length, 8);
});

test("a pull request gone from the listing is dropped", () => {
  const first = sweep({ repos: REPOS, client: fakeClient() });
  const next = sweep({ repos: REPOS, previous: first, client: fakeClient({ nodes: fixture.nodes.filter((n) => n.number !== 103) }) });
  assert.equal(next.prs.some((p) => p.number === 103), false);
  assert.equal(next.prs.length, 6);
});

test("a reused row still finds its stack parent among the listed pull requests", () => {
  const first = sweep({ repos: REPOS, client: fakeClient() });
  const reused = sweep({ repos: REPOS, previous: first, client: fakeClient({ rollups: { PR_101: "FAILURE" } }) });
  assert.equal(reused.reread, 1);
  assert.equal(reused.prs.find((p) => p.number === 102).stackParent, 101);
  assert.equal(reused.prs.find((p) => p.number === 106).stackParent, 90);
});

test("points sums the cost of every query and remaining comes from the last response", () => {
  const client = fakeClient({ cost: 3, remaining: 777 });
  const result = sweep({ repos: REPOS, client });
  assert.equal(result.points, 3 * client.calls);
  assert.equal(result.remaining, 777);
  assert.equal(result.resetAt, "2000-01-01T01:00:00Z");
});

test("under the budget floor the sweep stops after the listing", () => {
  const client = fakeClient({ remaining: 50 });
  assert.throws(() => sweep({ repos: REPOS, budgetFloor: 1000, client }), (e) => e.remaining === 50 && /budget low/.test(e.message));
  assert.equal(client.calls, 1);
});

test("the change key differs when any listed field differs", () => {
  const n = listed(fixture.nodes[0], {});
  for (const [k, v] of Object.entries({ updatedAt: "t9", headRefOid: "x", mergeable: "UNKNOWN", mergeStateStatus: "BEHIND", reviewDecision: "APPROVED", isDraft: true })) assert.notEqual(changeKey({ ...n, [k]: v }), changeKey(n), k);
});
