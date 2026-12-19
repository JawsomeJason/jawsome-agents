import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildPlan,
  fetchPrs,
  ghClient,
} from "../skills/ping/scripts/ping.mjs";

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const search = fixture("search.json").data.search;

const config = {
  channel: "C1",
  user: "UME",
  repos: ["example-org/web"],
  reviewers: { "sme-a": "U1", "sme-b": "U2" },
};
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
  parents = {},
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
      throw new Error(`unexpected node query ${query}`);
    }
    if (query.includes("pullRequests(headRefName")) {
      return Object.fromEntries([...query.matchAll(/p(\d+):repository[^]*?headRefName:"([^"]*)"/g)].map((m) => [`p${m[1]}`, { pullRequests: { nodes: parents[m[2]] ? [{ number: parents[m[2]], baseRefName: "main" }] : [] } }]));
    }
    throw new Error(`unexpected query ${query}`);
  };
  return client;
}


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
  assert.deepEqual(p.checks, [{ name: "build", bucket: "pass" }, { name: "lint", bucket: "fail" }, { name: "ui", bucket: "pending" }]);
});

const SEARCH_AUTHORS = 3;

test("the search asks for open, non-draft pull requests of the user in the configured repos", () => {
  const client = fakeClient();
  fetchPrs({ repos: ["example-org/web", "example-org/api"], config, client });
  assert.deepEqual(client.searches, ["@me", "app/dependabot", "app/renovate"].map((a) => `is:pr is:open draft:false author:${a} repo:example-org/web repo:example-org/api`));
});

test("the dependency-bot authors in the search come from the config", () => {
  const client = fakeClient();
  fetchPrs({ repos: config.repos, config: { ...config, botAuthors: ["app/other"] }, client });
  assert.deepEqual(client.searches, ["is:pr is:open draft:false author:@me repo:example-org/web", "is:pr is:open draft:false author:app/other repo:example-org/web"]);
});

test("the review decision, the ready time and a bot-opened thread are read", () => {
  const thread = { isResolved: false, opener: { nodes: [{ author: { __typename: "Bot" } }] }, comments: { nodes: [{ author: { login: "robot" } }] } };
  const pages = [{ pageInfo: { hasNextPage: false }, nodes: [node(5000, { reviewDecision: "APPROVED", createdAt: "2030-01-01T00:00:00Z", readied: { nodes: [{ createdAt: "2030-01-05T00:00:00Z" }] }, reviewThreads: { nodes: [thread] } }), node(5001, { createdAt: "2030-01-02T00:00:00Z", readied: { nodes: [] } })] }];
  const client = fakeClient({ pages });
  const [a, b] = fetchPrs({ repos: config.repos, config, client });
  assert.equal(a.reviewDecision, "APPROVED");
  assert.equal(a.readyAt, "2030-01-05T00:00:00Z");
  assert.deepEqual(a.threads, [{ resolved: false, lastAuthor: "robot", bot: true }]);
  assert.equal(b.reviewDecision, null);
  assert.equal(b.readyAt, "2030-01-02T00:00:00Z");
  assert.match(client.log[0].what, /reviewDecision/);
  assert.match(client.log[0].what, /READY_FOR_REVIEW_EVENT/);
});

test("the call count does not grow with the number of pull requests", () => {
  const counts = [3, 60].map((n) => {
    const batch = Array.from({ length: n }, (_, i) => node(2000 + i));
    const client = fakeClient({ pages: [{ pageInfo: { hasNextPage: false }, nodes: batch }] });
    const prs = fetchPrs({ repos: config.repos, config, client });
    assert.equal(prs.length, n);
    return client.calls;
  });
  assert.equal(counts[0], counts[1]);
  assert.equal(counts[0], SEARCH_AUTHORS + 1);
});

test("a second page of search results costs one more call, not one per pull request", () => {
  const first = { pageInfo: { hasNextPage: true, endCursor: "1" }, nodes: Array.from({ length: 100 }, (_, i) => node(3000 + i)) };
  const second = { pageInfo: { hasNextPage: false }, nodes: [node(3100)] };
  const client = fakeClient({ pages: [first, second] });
  const prs = fetchPrs({ repos: config.repos, config, client });
  assert.equal(prs.length, 101);
  assert.equal(client.calls, 2 * SEARCH_AUTHORS + 2);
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
  const prs = fetchPrs({ repos: config.repos, config, client });
  assert.deepEqual(prs.map((p) => p.parent), [4999, 4999, null, null]);
  assert.equal(client.log.filter((l) => l.what.includes("pullRequests(headRefName")).length, 1);
});

test("explicit references fetch only those pull requests, in one query", () => {
  const client = fakeClient();
  client.graphql = ((inner) => (query, vars) => {
    if (!query.includes("r0:repository(")) return inner(query, vars);
    client.calls++;
    return { r0: { pullRequest: search.nodes[2] }, r1: { pullRequest: search.nodes[0] } };
  })(client.graphql);
  const prs = fetchPrs({ refs: [{ repo: "example-org/web", number: 1513 }, { repo: "example-org/web", number: 1511 }], config, client });
  assert.deepEqual(prs.map((p) => p.number), [1513, 1511]);
  assert.equal(client.searches.length, 0);
  assert.equal(client.calls, 2);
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
