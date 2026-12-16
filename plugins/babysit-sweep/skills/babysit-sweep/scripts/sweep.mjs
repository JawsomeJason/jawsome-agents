#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

const PR_FIELDS = `id number title url isDraft headRefName baseRefName mergeable mergeStateStatus reviewDecision
  repository{nameWithOwner defaultBranchRef{name}}
  reviewThreads(first:100){pageInfo{hasNextPage endCursor} nodes{isResolved}}`;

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

function fillChecks(items, client) {
  const field = (t) => {
    const req = `isRequired(pullRequestId:${J(t.item.n.id)})`;
    return `commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100${after(t)}){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name status conclusion detailsUrl ${req}} ... on StatusContext{context state targetUrl ${req}}}}}}}}`;
  };
  drain(client, items, field, (item, node) => {
    const contexts = node?.commits.nodes[0]?.commit.statusCheckRollup?.contexts;
    for (const c of nodes(contexts).filter((x) => x.isRequired)) item.checks.push({ name: c.name ?? c.context, bucket: bucketOf(c), url: c.detailsUrl ?? c.targetUrl ?? null });
    return contexts?.pageInfo;
  });
}

function fillThreadOverflow(items, client) {
  drain(client, items.filter((i) => i.n.reviewThreads.pageInfo.hasNextPage), (t) => `reviewThreads(first:100,after:${J(t.after ?? t.item.n.reviewThreads.pageInfo.endCursor)}){pageInfo{hasNextPage endCursor} nodes{isResolved}}`, (item, node) => {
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
  drain(client, wanted, (t) => `reviewThreads(first:50${after(t)}){pageInfo{hasNextPage endCursor} nodes{isResolved path line comments(first:10){nodes{author{login} body}}}}`, (item, node) => {
    for (const t of nodes(node.reviewThreads).filter((x) => !x.isResolved)) {
      item.row.threads.push({ path: t.path, line: t.line, comments: nodes(t.comments).map((c) => ({ author: c.author?.login, body: c.body })) });
    }
    return node.reviewThreads.pageInfo;
  });
}

export function verdictOf(row) {
  if (row.mergeable === 'CONFLICTING' || row.mergeStateStatus === 'DIRTY') return 'conflict';
  if (row.mergeStateStatus === 'BEHIND') return 'behind';
  if (row.unresolvedThreads > 0 || row.reviewDecision === 'CHANGES_REQUESTED') return 'comments';
  if (row.failingChecks.length) return 'ci-failing';
  if (row.pendingChecks > 0) return 'ci-pending';
  if (row.reviewDecision === 'REVIEW_REQUIRED') return 'waiting-review';
  if (row.mergeable === 'UNKNOWN' || row.mergeStateStatus === 'UNKNOWN' || row.mergeStateStatus === 'BLOCKED') return 'unknown';
  return 'clean';
}

function toRow(n, checks, extraThreads) {
  const threads = [...nodes(n.reviewThreads), ...extraThreads];
  const row = {
    repo: n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    url: n.url,
    draft: n.isDraft,
    branch: n.headRefName,
    base: n.baseRefName,
    stackParent: null,
    reviewDecision: n.reviewDecision,
    mergeStateStatus: n.mergeStateStatus,
    mergeable: n.mergeable,
    failingChecks: checks.filter((c) => c.bucket === 'fail').map(({ name, url }) => ({ name, url })),
    pendingChecks: checks.filter((c) => c.bucket === 'pending').length,
    unresolvedThreads: threads.filter((t) => !t.isResolved).length,
  };
  return { ...row, verdict: verdictOf(row) };
}

export function sweep({ repos = [], refs, drafts = false, drill = false, author = '@me', client = ghClient() } = {}) {
  const found = refs ? fetchRefs(refs, client) : searchOpen({ repos, drafts, author }, client);
  const items = found.map((n) => ({ n, checks: [], extraThreads: [] }));
  fillChecks(items, client);
  fillThreadOverflow(items, client);
  for (const i of items) i.row = toRow(i.n, i.checks, i.extraThreads);
  fillParents(items, client);
  if (drill) fillThreadBodies(items, client);
  const prs = items.map((i) => i.row);
  const verdicts = {};
  for (const p of prs) verdicts[p.verdict] = (verdicts[p.verdict] ?? 0) + 1;
  return { calls: client.calls, verdicts, prs };
}

export const defaultConfigPath = () => join(homedir(), '.config', 'jawsome', 'babysit-sweep.json');

function main(argv) {
  const opt = { repo: [], pr: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--drafts' || a === '--drill') opt[a.slice(2)] = true;
    else if (a === '--repo' || a === '--pr' || a === '--author' || a === '--config') {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`);
      if (Array.isArray(opt[a.slice(2)])) opt[a.slice(2)].push(argv[++i]);
      else opt[a.slice(2)] = argv[++i];
    } else throw new Error(`unexpected argument ${a}`);
  }
  const configPath = opt.config ?? process.env.BABYSIT_SWEEP_CONFIG ?? defaultConfigPath();
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
  const refs = opt.pr.length ? opt.pr.map(parseRef) : undefined;
  const repos = opt.repo.length ? opt.repo : config.repos ?? [];
  if (!refs && !repos.length) throw new Error(`no repos: pass --repo owner/name, or list "repos" in ${configPath}`);
  const result = sweep({ repos, refs, drafts: opt.drafts, drill: opt.drill, author: opt.author ?? config.author });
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
