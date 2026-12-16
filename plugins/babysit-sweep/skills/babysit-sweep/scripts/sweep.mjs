#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { splitChecks } from './decide.mjs';

export const PAGE = Math.max(1, Number.parseInt(process.env.SWEEP_PAGE ?? '', 10) || 25);

const quietEnv = () => ({ ...process.env, GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' });

export function ghClient() {
  const client = { calls: 0 };
  client.graphql = (query, vars = {}) => {
    client.calls++;
    const args = ['api', 'graphql', '-f', `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => ['-f', `${k}=${v}`])];
    try {
      return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: quietEnv(), stdio: ['ignore', 'pipe', 'pipe'] })).data;
    } catch (error) {
      throw new Error(String(error.stderr ?? '').trim() || error.message.split('\n')[0]);
    }
  };
  return client;
}

const J = JSON.stringify;
const nodes = (conn) => conn?.nodes ?? [];
const split = (repo) => repo.split('/');

const THREAD = 'isResolved isOutdated path first:comments(first:1){nodes{author{login __typename}}} last:comments(last:1){nodes{author{login}}}';
const PR_FIELDS = `id number title url isDraft headRefName headRefOid baseRefName mergeable mergeStateStatus reviewDecision author{login}
  repository{nameWithOwner defaultBranchRef{name}}
  reviewThreads(first:100){pageInfo{hasNextPage endCursor} nodes{${THREAD}}}`;

const SEARCH = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:${PAGE},after:$after){pageInfo{hasNextPage endCursor} nodes{... on PullRequest{${PR_FIELDS}}}}}`;

function searchOpen({ repos, drafts, author }, client) {
  const q = ['is:pr is:open', drafts ? '' : 'draft:false', `author:${author}`, ...repos.map((r) => `repo:${r}`)].filter(Boolean).join(' ');
  const found = [];
  for (let after; ; ) {
    const { search } = client.graphql(SEARCH, after ? { q, after } : { q });
    found.push(...search.nodes.filter((n) => n?.number));
    if (!search.pageInfo.hasNextPage) return found;
    after = search.pageInfo.endCursor;
  }
}

function fetchRefs(refs, client) {
  const found = [];
  for (let i = 0; i < refs.length; i += PAGE) {
    const part = refs.slice(i, i + PAGE);
    const body = part.map((r, k) => `r${k}:repository(owner:${J(split(r.repo)[0])},name:${J(split(r.repo)[1])}){pullRequest(number:${r.number}){${PR_FIELDS}}}`).join(' ');
    const data = client.graphql(`query{${body}}`);
    part.forEach((r, k) => {
      const pr = data[`r${k}`]?.pullRequest;
      if (!pr) throw new Error(`pull request ${r.repo}#${r.number} not found`);
      found.push(pr);
    });
  }
  return found;
}

export function parseRef(text) {
  const m = /^(?:https:\/\/github\.com\/)?([^/\s#]+\/[^/\s#]+)(?:#|\/pull\/)(\d+)$/.exec(text);
  if (!m) throw new Error(`cannot read "${text}" as owner/repo#number`);
  return { repo: m[1], number: Number(m[2]) };
}

function aliased(client, ids, body) {
  const out = [];
  for (let i = 0; i < ids.length; i += PAGE) {
    const part = ids.slice(i, i + PAGE);
    const data = client.graphql(`query{${part.map((id, k) => `a${k}:node(id:${J(id)}){... on PullRequest{${body(i + k)}}}`).join(' ')}}`);
    out.push(...part.map((_, k) => data[`a${k}`]));
  }
  return out;
}

function drain(client, items, body, read) {
  let todo = items.map((item) => ({ item, after: null }));
  while (todo.length) {
    const res = aliased(client, todo.map((t) => t.item.n.id), (k) => body(todo[k]));
    todo = todo.filter((t, k) => {
      const page = read(t.item, res[k]);
      t.after = page?.hasNextPage ? page.endCursor : null;
      return t.after;
    });
  }
}

const after = (t) => (t.after ? `,after:${J(t.after)}` : '');

const bucketOf = (c) => {
  if (c.__typename === 'StatusContext') return { SUCCESS: 'pass', ERROR: 'fail', FAILURE: 'fail' }[c.state] ?? 'pending';
  if (c.status !== 'COMPLETED') return 'pending';
  return ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion) ? 'pass' : 'fail';
};

export function lastRunPerName(checks) {
  const last = new Map();
  for (const c of checks) if (!last.has(c.name) || c.at >= last.get(c.name).at) last.set(c.name, c);
  return [...last.values()].map(({ at, ...check }) => check);
}

function fillChecks(items, client) {
  const field = (t) => {
    const req = `isRequired(pullRequestId:${J(t.item.n.id)})`;
    return `commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100${after(t)}){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion detailsUrl startedAt ${req}} ... on StatusContext{context state targetUrl createdAt ${req}}}}}}}}`;
  };
  drain(client, items, field, (item, node) => {
    const contexts = node?.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
    for (const c of nodes(contexts)) item.checks.push({ name: c.name ?? c.context, bucket: bucketOf(c), required: Boolean(c.isRequired), url: c.detailsUrl ?? c.targetUrl ?? null, at: c.startedAt ?? c.createdAt ?? '' });
    return contexts?.pageInfo;
  });
}

function fillThreadOverflow(items, client) {
  drain(client, items.filter((i) => i.n.reviewThreads.pageInfo.hasNextPage), (t) => `reviewThreads(first:100,after:${J(t.after ?? t.item.n.reviewThreads.pageInfo.endCursor)}){pageInfo{hasNextPage endCursor} nodes{${THREAD}}}`, (item, node) => {
    item.extraThreads.push(...nodes(node.reviewThreads));
    return node.reviewThreads.pageInfo;
  });
}

function fillParents(items, client) {
  const parentIn = (row) => items.find((i) => i.row !== row && i.row.repo === row.repo && i.row.branch === row.base)?.row;
  const outside = new Map();
  for (const { row, n } of items) {
    const parent = parentIn(row);
    if (parent) row.stackParent = parent.number;
    else if (row.base !== n.repository.defaultBranchRef?.name) outside.set(`${row.repo}\0${row.base}`, { repo: row.repo, base: row.base });
  }
  if (!outside.size) return;
  const asks = [...outside.entries()];
  const body = asks.map(([, a], i) => `p${i}:repository(owner:${J(split(a.repo)[0])},name:${J(split(a.repo)[1])}){pullRequests(headRefName:${J(a.base)},states:OPEN,first:1){nodes{number}}}`).join(' ');
  const data = client.graphql(`query{${body}}`);
  asks.forEach(([key], i) => {
    const found = data[`p${i}`]?.pullRequests.nodes[0];
    for (const { row } of items) if (found && `${row.repo}\0${row.base}` === key) row.stackParent = found.number;
  });
}

function fillThreadBodies(items, client) {
  const wanted = items.filter((i) => i.row.unresolvedThreads > 0);
  for (const i of wanted) i.row.threads = [];
  drain(client, wanted, (t) => `reviewThreads(first:50${after(t)}){pageInfo{hasNextPage endCursor} nodes{${THREAD} line comments(first:10){nodes{author{login} body}}}}`, (item, node) => {
    for (const t of nodes(node.reviewThreads).filter((x) => !x.isResolved)) {
      item.row.threads.push({ ...threadOf(t), line: t.line, comments: nodes(t.comments).map((c) => ({ author: c.author?.login, body: c.body })) });
    }
    return node.reviewThreads.pageInfo;
  });
}

export function verdictOf(row) {
  if (row.mergeable === 'CONFLICTING' || row.mergeStateStatus === 'DIRTY') return 'conflict';
  if (row.mergeStateStatus === 'BEHIND') return 'behind';
  if (row.held && row.mergeable === 'MERGEABLE') return 'ci-held';
  if (row.unresolvedThreads > 0 || row.reviewDecision === 'CHANGES_REQUESTED') return 'comments';
  if (row.failingChecks.length) return 'ci-failing';
  if (row.pendingChecks > 0) return 'ci-pending';
  if (row.reviewDecision === 'REVIEW_REQUIRED') return 'waiting-review';
  if (row.mergeable === 'UNKNOWN' || row.mergeStateStatus === 'UNKNOWN' || row.mergeStateStatus === 'BLOCKED') return 'unknown';
  return 'clean';
}

const threadOf = (t) => {
  const first = t.first?.nodes[0]?.author;
  return { path: t.path ?? null, outdated: Boolean(t.isOutdated), firstAuthor: first?.login ?? null, firstIsBot: first?.__typename === 'Bot', lastAuthor: t.last?.nodes[0]?.author?.login ?? null };
};

function toRow(n, checks, extraThreads, config) {
  const threads = [...nodes(n.reviewThreads), ...extraThreads];
  const { counted } = splitChecks(checks, config);
  const row = {
    repo: n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    url: n.url,
    draft: n.isDraft,
    author: n.author?.login ?? null,
    branch: n.headRefName,
    base: n.baseRefName,
    headSha: n.headRefOid,
    stackParent: null,
    reviewDecision: n.reviewDecision,
    mergeStateStatus: n.mergeStateStatus,
    mergeable: n.mergeable,
    checks,
    threads: threads.filter((t) => !t.isResolved).map(threadOf),
    failingChecks: counted.filter((c) => c.bucket === 'fail').map(({ name, url }) => ({ name, url })),
    pendingChecks: counted.filter((c) => c.bucket === 'pending').length,
    unresolvedThreads: threads.filter((t) => !t.isResolved).length,
  };
  return row;
}

/** A head with no checks at all, while the same repository's other pull requests have them, has its runs held for approval. */
function markHeld(rows) {
  const withChecks = new Set(rows.filter((r) => r.checks.length).map((r) => r.repo));
  for (const r of rows) r.verdict = verdictOf({ ...r, held: !r.checks.length && withChecks.has(r.repo) });
}

export function sweep({ repos = [], refs, drafts = false, drill = false, author = '@me', config = {}, client = ghClient() } = {}) {
  const found = refs ? fetchRefs(refs, client) : searchOpen({ repos, drafts, author }, client);
  const items = found.map((n) => ({ n, checks: [], extraThreads: [] }));
  fillChecks(items, client);
  for (const i of items) i.checks = lastRunPerName(i.checks);
  fillThreadOverflow(items, client);
  for (const i of items) i.row = toRow(i.n, i.checks, i.extraThreads, config);
  markHeld(items.map((i) => i.row));
  fillParents(items, client);
  if (drill) fillThreadBodies(items, client);
  const prs = items.map((i) => i.row);
  const verdicts = {};
  for (const p of prs) verdicts[p.verdict] = (verdicts[p.verdict] ?? 0) + 1;
  return { calls: client.calls, verdicts, prs };
}

export const defaultConfigPath = () => join(homedir(), '.config', 'jawsome', 'babysit-sweep.json');
export const readConfig = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});

/** Keeps a snapshot under a timestamped name, so replay.mjs can run a later decide over real days. */
export function record(dir, snapshot) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(snapshot));
}

function main(argv) {
  const opt = { repo: [], pr: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--drafts' || a === '--drill') opt[a.slice(2)] = true;
    else if (['--repo', '--pr', '--author', '--config', '--record'].includes(a)) {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      if (Array.isArray(opt[a.slice(2)])) opt[a.slice(2)].push(argv[++i]);
      else opt[a.slice(2)] = argv[++i];
    } else throw new Error(`unexpected argument ${a}`);
  }
  const configPath = opt.config ?? process.env.BABYSIT_SWEEP_CONFIG ?? defaultConfigPath();
  const config = readConfig(configPath);
  const refs = opt.pr.length ? opt.pr.map(parseRef) : undefined;
  const repos = opt.repo.length ? opt.repo : config.repos ?? [];
  if (!refs && !repos.length) throw new Error(`no repos: pass --repo owner/name, or list "repos" in ${configPath}`);
  const result = sweep({ repos, refs, drafts: opt.drafts, drill: opt.drill, author: opt.author ?? config.author, config });
  if (opt.record) record(opt.record, result);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
