import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildPlan,
  fetchOwners,
  fetchPrs,
  ghClient,
} from "../skills/ping/scripts/ping.mjs";

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const search = fixture("search.json").data.search;
const codeowners = readFileSync(new URL("./fixtures/CODEOWNERS", import.meta.url), "utf8");
const releaseCodeowners = "*\npackages/kit/src/ @example-org/core-sme\n";

const config = {
  channel: "C1",
  user: "UME",
  repos: ["example-org/web"],
  reviewers: { "sme-a": "U1", "sme-b": "U2" },
  layouts: {
    C1: {
      groups: [
        { team: "example-org/core-sme", mention: "{who}, these need your blessing" },
        { team: "example-org/core" },
      ],
    },
  },
};
const plain = { ...config, layouts: undefined };
const NOW = new Date("2030-01-15T15:00:00Z");

const node = (n, o = {}) => ({
  ...search.nodes[2],
  id: `PR_${n}`,
  number: n,
  url: `https://git.example/example-org/web/pull/${n}`,
  headRefName: `feat/${n}`,
  ...o,
});

const required = (name, extra = {}) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", isRequired: true, ...extra });

function fakeClient({
  pages = [search],
  contexts = {},
  morePaths = {},
  parents = {},
  rules = { main: [{ type: "pull_request", parameters: { require_code_owner_review: true } }], release: [{ type: "pull_request", parameters: { require_code_owner_review: true } }] },
  owned = { main: codeowners, release: releaseCodeowners },
  restFiles = {},
  classic = {},
} = {}) {
  const client = { calls: 0, log: [], searches: [] };
  const record = (kind, what) => {
    client.calls++;
    client.log.push({ kind, what });
  };
  const ids = (query) => [...query.matchAll(/a\d+:node\(id:"([^"]*)"/g)].map((m) => m[1]);
  client.graphql = (query, vars = {}) => {
    record("graphql", query);
    if (query.includes("search(")) {
      client.searches.push(vars.q);
      return { search: pages[vars.after ? Number(vars.after) : 0] };
    }
    if (query.includes(":node(id:")) {
      const list = ids(query);
      if (query.includes("isRequired")) {
        return Object.fromEntries(list.map((id, k) => [`a${k}`, { commits: { nodes: [{ commit: { statusCheckRollup: contexts[id] ? { contexts: { pageInfo: { hasNextPage: false }, nodes: contexts[id] } } : null } }] } }]));
      }
      return Object.fromEntries(list.map((id, k) => [`a${k}`, { files: morePaths[id] }]));
    }
    if (query.includes("pullRequests(headRefName")) {
      return Object.fromEntries([...query.matchAll(/p(\d+):repository[^]*?headRefName:"([^"]*)"/g)].map((m) => [`p${m[1]}`, { pullRequests: { nodes: parents[m[2]] ? [{ number: parents[m[2]], baseRefName: "main" }] : [] } }]));
    }
    if (query.includes("object(expression")) {
      const branch = /expression:"([^:]*):/.exec(query)[1];
      return { repository: { f0: null, f1: null, f2: owned[branch] === undefined ? null : { text: owned[branch] } } };
    }
    throw new Error(`unexpected query ${query}`);
  };
  client.rest = (path) => {
    record("rest", path);
    if (path.includes("/protection")) {
      const found = classic[decodeURIComponent(/\/branches\/(.*)\/protection/.exec(path)[1])];
      if (found instanceof Error) throw found;
      if (!found) throw new Error("gh: Not Found (HTTP 404)");
      return found;
    }
    return rules[decodeURIComponent(path.split("/rules/branches/")[1])] ?? [];
  };
  client.lines = (path) => {
    record("lines", path);
    return restFiles[path] ?? ["sme-a", "sme-b"];
  };
  return client;
}

const read = (client, cfg = config) => {
  const prs = fetchPrs({ repos: cfg.repos, config: cfg, client });
  return { prs, owners: fetchOwners(prs, cfg, client) };
};

test("one search reads every field the plan needs, in the shape the plan has always read", () => {
  const client = fakeClient({ contexts: { PR_1511: [required("build"), required("lint", { conclusion: "FAILURE" }), required("optional", { isRequired: false, conclusion: "FAILURE" }), { __typename: "StatusContext", context: "ui", state: "PENDING", isRequired: true }] } });
  const prs = fetchPrs({ repos: config.repos, config, client });
  const p = prs.find((x) => x.number === 1511);
  assert.deepEqual(
    { repo: p.repo, branch: p.branch, baseBranch: p.baseBranch, author: p.author, conflicting: p.conflicting, isDraft: p.isDraft, state: p.state },
    { repo: "example-org/web", branch: "feat/1511", baseBranch: "main", author: "me", conflicting: false, isDraft: false, state: "OPEN" },
  );
  assert.deepEqual(p.reviewRequests, [{ login: "sme-a", slug: undefined }, { login: undefined, slug: "core-sme" }]);
  assert.deepEqual(p.reviews, [{ author: "review-bot", bot: true, state: "COMMENTED", submittedAt: "2030-01-11T00:00:00Z" }]);
  assert.deepEqual(p.commits, [{ date: "2030-01-10T00:00:00Z" }]);
  assert.deepEqual(p.files, ["packages/lint-config/index.js"]);
  assert.deepEqual(p.checks, [{ name: "build", bucket: "pass" }, { name: "lint", bucket: "fail" }, { name: "ui", bucket: "pending" }]);
});

test("the search asks for open, non-draft pull requests of the user in the configured repos", () => {
  const client = fakeClient();
  fetchPrs({ repos: ["example-org/web", "example-org/api"], config, client });
  assert.equal(client.searches[0], "is:pr is:open draft:false author:@me repo:example-org/web repo:example-org/api");
});

test("the call count does not grow with the number of pull requests", () => {
  const counts = [3, 60].map((n) => {
    const batch = Array.from({ length: n }, (_, i) => node(2000 + i));
    const client = fakeClient({ pages: [{ pageInfo: { hasNextPage: false }, nodes: batch }] });
    const { prs } = read(client);
    assert.equal(prs.length, n);
    return client.calls;
  });
  assert.equal(counts[0], counts[1]);
  assert.equal(counts[0], 5);
});

test("a second page of search results costs one more call, not one per pull request", () => {
  const first = { pageInfo: { hasNextPage: true, endCursor: "1" }, nodes: Array.from({ length: 100 }, (_, i) => node(3000 + i)) };
  const second = { pageInfo: { hasNextPage: false }, nodes: [node(3100)] };
  const client = fakeClient({ pages: [first, second] });
  const prs = fetchPrs({ repos: config.repos, config: plain, client });
  assert.equal(prs.length, 101);
  assert.equal(client.calls, 4);
});

test("a stack parent comes from the batch, and only a base outside it costs a lookup", () => {
  const client = fakeClient();
  const prs = fetchPrs({ repos: config.repos, config, client });
  assert.deepEqual(prs.map((p) => [p.number, p.parent]), [[1511, null], [1514, 1511], [1513, null], [1515, 1513], [1520, null]]);
  const lookups = client.log.filter((l) => l.what.includes("pullRequests(headRefName"));
  assert.equal(lookups.length, 1);
  assert.match(lookups[0].what, /"release"/);
  assert.doesNotMatch(lookups[0].what, /feat\/15|feat\/11/);
});

test("a base that is neither in the batch nor the default branch is looked up once for all of them", () => {
  const batch = { pageInfo: { hasNextPage: false }, nodes: [node(4001, { baseRefName: "feat/other" }), node(4002, { baseRefName: "feat/other" }), node(4003, { baseRefName: "feat/third" }), node(4004)] };
  const client = fakeClient({ pages: [batch], parents: { "feat/other": 4999 } });
  const prs = fetchPrs({ repos: config.repos, config: plain, client });
  assert.deepEqual(prs.map((p) => p.parent), [4999, 4999, null, null]);
  assert.equal(client.log.filter((l) => l.what.includes("pullRequests(headRefName")).length, 1);
});

test("files past the first hundred and renamed files are read for the pull requests that need them", () => {
  const batch = {
    pageInfo: { hasNextPage: false },
    nodes: [
      node(5001, { files: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [{ path: "a", changeType: "MODIFIED" }] } }),
      node(5002, { files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "new/name.ts", changeType: "RENAMED" }] } }),
    ],
  };
  const client = fakeClient({
    pages: [batch],
    morePaths: { PR_5001: { pageInfo: { hasNextPage: false }, nodes: [{ path: "b", changeType: "MODIFIED" }] } },
    restFiles: { "repos/example-org/web/pulls/5002/files": ["new/name.ts", "old/name.ts"] },
  });
  const prs = fetchPrs({ repos: config.repos, config, client });
  assert.deepEqual(prs[0].files, ["a", "b"]);
  assert.deepEqual(prs[1].files, ["new/name.ts", "old/name.ts"]);
});

test("a channel without a layout never pages files or looks at renames", () => {
  const batch = { pageInfo: { hasNextPage: false }, nodes: [node(5003, { files: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [{ path: "a", changeType: "RENAMED" }] } })] };
  const client = fakeClient({ pages: [batch] });
  fetchPrs({ repos: config.repos, config: plain, client });
  assert.equal(client.calls, 2);
});

test("explicit references fetch only those pull requests, in one query", () => {
  const client = fakeClient();
  client.graphql = ((inner) => (query, vars) => {
    if (!query.includes("r0:repository(")) return inner(query, vars);
    client.calls++;
    return { r0: { pullRequest: search.nodes[2] }, r1: { pullRequest: search.nodes[0] } };
  })(client.graphql);
  const prs = fetchPrs({ refs: [{ repo: "example-org/web", number: 1513 }, { repo: "example-org/web", number: 1511 }], config: plain, client });
  assert.deepEqual(prs.map((p) => p.number), [1513, 1511]);
  assert.equal(client.searches.length, 0);
  assert.equal(client.calls, 2);
});

test("drafts and closed pull requests never reach owner lookup", () => {
  const pr = (number, baseBranch, o = {}) => ({ repo: "example-org/web", number, branch: `feat/${number}`, baseBranch, state: "OPEN", isDraft: false, ...o });
  const draft = pr(1, "draft-base", { isDraft: true });
  const closed = pr(2, "closed-base", { state: "CLOSED" });
  const merged = pr(3, "merged-base", { state: "MERGED" });
  const idle = fakeClient();
  assert.deepEqual(fetchOwners([draft, closed, merged], config, idle), { repos: {}, teams: {} });
  assert.equal(idle.calls, 0);
  const mixed = fakeClient();
  const owners = fetchOwners([draft, closed, merged, pr(4, "main")], config, mixed);
  assert.deepEqual(Object.keys(owners.repos), ["example-org/web@main"]);
  assert.ok(mixed.log.every((l) => !/draft-base|closed-base|merged-base/.test(l.what)));
});

test("owner data is read for the base branch the stack finally merges into, and once per base", () => {
  const client = fakeClient();
  const { owners } = read(client);
  assert.deepEqual(Object.keys(owners.repos).sort(), ["example-org/web@main", "example-org/web@release"]);
  const asked = client.log.filter((l) => l.kind === "rest").map((l) => l.what);
  assert.deepEqual(asked.sort(), ["repos/example-org/web/rules/branches/main", "repos/example-org/web/rules/branches/release"]);
  assert.ok(client.log.every((l) => !l.what.includes("feat/1511") && !l.what.includes("feat/1513")));
});

test("a stack lands whole in the strictest group, one post under the stack header", () => {
  const client = fakeClient();
  const { prs, owners } = read(client);
  const plan = buildPlan({ prs, history: [], config, owners, now: NOW });
  const sends = plan.actions.filter((a) => a.kind === "send");
  const stack = sends.find((a) => a.pr.includes("example-org/web#1511"));
  assert.deepEqual(stack.pr.sort(), ["example-org/web#1511", "example-org/web#1513", "example-org/web#1514", "example-org/web#1515", "example-org/web#1520"]);
  const [singles, block] = stack.args.message.split("\n\nStack, review in this order:\n");
  assert.match(singles, /#1520/);
  for (const n of [1511, 1513, 1514, 1515]) assert.match(block, new RegExp(`#${n}>`));
  assert.match(stack.args.message, /<@U1> or <@U2>, these need your blessing$/);
  assert.equal(sends.filter((a) => a.pr.includes("example-org/web#1515")).length, 1);
});

test("a pull request on a branch other than the default is grouped by that branch's rules", () => {
  const client = fakeClient();
  const { prs, owners } = read(client);
  const plan = buildPlan({ prs, history: [], config, owners, now: NOW });
  const release = plan.actions.find((a) => a.kind === "send" && a.pr.includes("example-org/web#1520"));
  assert.match(release.args.message, /these need your blessing$/);
  const onMain = buildPlan({ prs: prs.map((p) => (p.number === 1520 ? { ...p, baseBranch: "main" } : p)), history: [], config, owners, now: NOW });
  const core = onMain.actions.find((a) => a.kind === "send" && a.pr.includes("example-org/web#1520"));
  assert.doesNotMatch(core.args.message, /blessing/);
});

const storefront = {
  ...config,
  repos: ["example-org/storefront"],
  layouts: { C1: { groups: [{ team: "example-org/ui-sme", mention: "{who}, these need your blessing" }, { team: "example-org/ui" }] } },
};
const storefrontCodeowners = "* @example-org/ui\n/* @example-org/ui-sme\n.github/ @example-org/ui-sme\n*.test.*\n";
const onRelease = (n, ...paths) =>
  node(n, {
    baseRefName: "release",
    repository: { nameWithOwner: "example-org/storefront", defaultBranchRef: { name: "main" } },
    files: { pageInfo: { hasNextPage: false }, nodes: paths.map((path) => ({ path, changeType: "MODIFIED" })) },
  });
const storefrontPlan = (nodes, opts) => {
  const client = fakeClient({ pages: [{ pageInfo: { hasNextPage: false }, nodes }], owned: { release: storefrontCodeowners }, ...opts });
  const { prs, owners } = read(client, storefront);
  return { client, plan: buildPlan({ prs, history: [], config: storefront, owners, now: NOW }) };
};

test("a pull request on release is grouped by release's own CODEOWNERS and ruleset, with the mention line", () => {
  const rules = { release: [{ type: "pull_request", parameters: { require_code_owner_review: true } }] };
  const { plan } = storefrontPlan([onRelease(7001, ".github/workflows/ci.yml"), onRelease(7002, "apps/product/src/Dialog.tsx")], { rules });
  const sends = plan.actions.filter((a) => a.kind === "send");
  assert.equal(sends.length, 2);
  assert.match(sends.find((a) => a.pr.includes("example-org/storefront#7001")).args.message, /<@U1> or <@U2>, these need your blessing$/);
  assert.doesNotMatch(sends.find((a) => a.pr.includes("example-org/storefront#7002")).args.message, /blessing/);
});

test("owner lookups cost the same for one pull request on a base as for many", () => {
  const rules = { release: [{ type: "pull_request", parameters: { require_code_owner_review: true } }] };
  const owned = (nodes) => {
    const client = fakeClient({ pages: [{ pageInfo: { hasNextPage: false }, nodes }], owned: { release: storefrontCodeowners }, rules });
    const prs = fetchPrs({ repos: storefront.repos, config: storefront, client });
    const before = client.calls;
    fetchOwners(prs, storefront, client);
    return client.calls - before;
  };
  assert.equal(owned([onRelease(1, "a.ts")]), owned([1, 2, 3, 4, 5].map((n) => onRelease(n, `a${n}.ts`))));
});

test("a base with no pull_request ruleset falls back to classic branch protection", () => {
  const classic = { release: { required_pull_request_reviews: { require_code_owner_reviews: true } } };
  const { client, plan } = storefrontPlan([onRelease(7003, ".github/workflows/ci.yml")], { rules: { release: [] }, classic });
  assert.match(plan.actions[0].args.message, /these need your blessing$/);
  assert.deepEqual(client.log.filter((l) => l.kind === "rest").map((l) => l.what), ["repos/example-org/storefront/rules/branches/release", "repos/example-org/storefront/branches/release/protection"]);
});

test("a base with neither ruleset nor protection needs only the general approval", () => {
  const { plan } = storefrontPlan([onRelease(7004, ".github/workflows/ci.yml")], { rules: { release: [] } });
  assert.doesNotMatch(plan.actions[0].args.message, /blessing/);
});

test("classic protection is not read when a pull_request ruleset answers, and an error other than 404 is not swallowed", () => {
  const withRule = storefrontPlan([onRelease(7005, "a.ts")], { rules: { release: [{ type: "pull_request", parameters: {} }] } });
  assert.ok(withRule.client.log.every((l) => !l.what.includes("/protection")));
  const forbidden = new Error("gh: Resource not accessible (HTTP 403)");
  const client = fakeClient({ pages: [{ pageInfo: { hasNextPage: false }, nodes: [onRelease(7006, "a.ts")] }], rules: { release: [] }, classic: { release: forbidden } });
  assert.throws(() => read(client, storefront), /HTTP 403/);
});

test("a pull request whose base branch has no owner data is skipped, never put in the last group", () => {
  const client = fakeClient();
  const { prs, owners } = read(client);
  const onlyMain = { ...owners, repos: { "example-org/web@main": owners.repos["example-org/web@main"] } };
  const plan = buildPlan({ prs, history: [], config, owners: onlyMain, now: NOW });
  const skip = plan.actions.find((a) => a.pr === "example-org/web#1520");
  assert.deepEqual([skip.kind, skip.reason], ["skip", "no file list or code owner data, so it cannot be grouped"]);
  assert.ok(!plan.actions.some((a) => a.kind === "send" && [a.pr].flat().includes("example-org/web#1520")));
});

test("a stacked pull request on a parent outside the batch is grouped by the parent's base and threaded under the parent", () => {
  const batch = { pageInfo: { hasNextPage: false }, nodes: [node(6001, { baseRefName: "feat/other", files: { pageInfo: { hasNextPage: false }, nodes: [{ path: "packages/lint-config/x.js", changeType: "MODIFIED" }] } })] };
  const { prs, owners } = read(fakeClient({ pages: [batch], parents: { "feat/other": 4999 } }));
  assert.deepEqual([prs[0].parent, prs[0].parentBase], [4999, "main"]);
  const history = [{ ts: "1", user: "UME", text: "<https://git.example/example-org/web/pull/4999|#4999>" }];
  const [send] = buildPlan({ prs, history, config, owners, now: NOW }).actions;
  assert.equal(send.kind, "send");
  assert.equal(send.args.thread_ts, "1");
  assert.match(send.args.message, /these need your blessing$/);
});

test("a pull request keeps the repo spelling the config uses", () => {
  const spelled = { ...config, repos: ["Example-Org/Web"] };
  const prs = fetchPrs({ repos: spelled.repos, config: spelled, client: fakeClient() });
  assert.ok(prs.every((p) => p.repo === "Example-Org/Web"));
});

test("gh runs with the agent variables removed and its hint piped away", () => {
  const dir = mkdtempSync(join(tmpdir(), "ping-gh-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\necho "agent=$AI_AGENT$CLAUDECODE notifier=$GH_NO_UPDATE_NOTIFIER" > "${dir}/env"\necho "hint: use gh event listen" >&2\necho '{"ok":true}'\n`);
  chmodSync(gh, 0o755);
  const saved = { PATH: process.env.PATH, AI_AGENT: process.env.AI_AGENT, CLAUDECODE: process.env.CLAUDECODE };
  Object.assign(process.env, { PATH: `${dir}:${saved.PATH}`, AI_AGENT: "1", CLAUDECODE: "1" });
  try {
    const client = ghClient();
    assert.deepEqual(client.rest("repos/x"), { ok: true });
    assert.equal(client.calls, 1);
    assert.equal(readFileSync(join(dir, "env"), "utf8").trim(), "agent= notifier=1");
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});
