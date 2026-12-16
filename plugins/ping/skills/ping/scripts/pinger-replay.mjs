#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NUDGE_PHRASE, buildPlan } from './ping.mjs';
import { checksAt, draftAt, localParts, normalize, prRefs, readJsonl, requiredChecks, slug } from './pinger-table.mjs';

const WEEK_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_BOTS = ['app/dependabot', 'app/renovate'];
const GAP_MS = 30 * 24 * 3600 * 1000;
const REPING = /needs re-approval|feedback addressed/;
const iso = (t) => new Date(t).toISOString();
const tsMs = (ts) => Math.round(Number(ts) * 1000);
const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};
const round = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

export function stateAt(model, t) {
  let state = 'OPEN';
  for (const e of model.events) {
    if (e.t > t) break;
    if (e.type === 'merged') state = 'MERGED';
    else if (e.type === 'closed' && state !== 'MERGED') state = 'CLOSED';
    else if (e.type === 'reopened' && state !== 'MERGED') state = 'OPEN';
  }
  return state;
}

export function reviewsAt(model, t) {
  const dismissals = model.events.filter((e) => e.type === 'dismissed');
  const used = new Set();
  return model.events
    .filter((e) => e.type === 'review' && e.t <= t)
    .map((e) => {
      let state = e.state;
      if (state === 'DISMISSED') {
        const d = dismissals.find((x) => !used.has(x) && x.login === e.login && x.t >= e.t);
        if (d) {
          used.add(d);
          state = d.t <= t ? 'DISMISSED' : d.previous;
        }
      }
      return { author: e.login, bot: e.bot, state, submittedAt: iso(e.t) };
    });
}

export function requestsAt(model, t) {
  const open = new Map();
  for (const e of model.events) {
    if (e.t > t) break;
    const key = e.slug ? `team:${e.slug}` : `user:${e.login}`;
    if (e.type === 'requested') open.set(key, { login: e.login, slug: e.slug, t: e.t });
    else if (e.type === 'unrequested') open.delete(key);
    else if (e.type === 'review') for (const [k, v] of open) if (v.login && v.login === e.login) open.delete(k);
  }
  return [...open.values()].map(({ login, slug: s }) => ({ login, slug: s }));
}

export function inferredReviewDecision(reviews, requests, author, teams = {}, bots = new Set()) {
  const opinion = new Map();
  for (const r of reviews) {
    if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') opinion.set(r.author, r.state);
    else if (r.state === 'DISMISSED') opinion.delete(r.author);
  }
  const approvers = [...opinion].filter(([who, state]) => state === 'APPROVED' && who !== author).map(([who]) => who);
  if ([...opinion.values()].includes('CHANGES_REQUESTED')) return 'CHANGES_REQUESTED';
  const people = approvers.filter((who) => !bots.has(who));
  const met = requests.filter((q) => q.slug).every((q) => people.some((who) => !teams[q.slug] || teams[q.slug].includes(who)));
  return approvers.length && met ? 'APPROVED' : 'REVIEW_REQUIRED';
}

const readyAtOf = (model, t) => iso(model.events.filter((e) => e.type === 'ready' && e.t <= t).at(-1)?.t ?? model.createdAt);

export function prAt(model, ref, t, ctx = {}) {
  if (model.createdAt > t) return null;
  const [repo, number] = ref.split('#');
  const reviews = reviewsAt(model, t);
  const requests = requestsAt(model, t);
  const lastBy = new Map();
  for (const r of reviews) lastBy.set(r.author, r);
  const chk = checksAt(model, t, ctx.required?.[repo] ?? []);
  return {
    repo, number: Number(number), title: model.title, url: `${ctx.origin ?? ''}/${repo}/pull/${number}`,
    branch: model.head, baseBranch: model.base, parent: null, conflicting: false,
    checks: chk.usedRequired ? [...chk.failing.map((name) => ({ name, bucket: 'fail' })), ...chk.pending.map((name) => ({ name, bucket: 'pending' }))] : [],
    isDraft: draftAt(model, t), state: stateAt(model, t), author: model.author,
    reviewDecision: inferredReviewDecision(reviews, requests, model.author, ctx.teams, ctx.bots), readyAt: readyAtOf(model, t),
    reviewRequests: requests, reviews, latestReviews: [...lastBy.values()],
    commits: model.events.filter((e) => e.type === 'commit' && e.t <= t).map((e) => ({ date: iso(e.t) })),
    threads: model.threads
      .filter((th) => th.comments.some((c) => c.t <= t))
      .map((th) => ({ resolved: th.resolved, lastAuthor: th.comments.filter((c) => c.t <= t).at(-1).login, bot: Boolean(ctx.bots?.has(th.comments[0].login)) })),
  };
}

export function batchAt(models, t, ctx, defaultBranch = 'main') {
  const authors = ctx.authors ?? [ctx.login];
  const all = Object.entries(models).map(([ref, m]) => prAt(m, ref, t, ctx)).filter(Boolean);
  const batch = all.filter((p) => p.state === 'OPEN' && !p.isDraft && authors.includes(p.author));
  for (const pr of batch) {
    const parent = batch.find((p) => p !== pr && p.repo === pr.repo && p.branch === pr.baseBranch)
      ?? (pr.baseBranch !== defaultBranch ? all.find((p) => p.repo === pr.repo && p.state === 'OPEN' && p.branch === pr.baseBranch) : null);
    if (parent) pr.parent = parent.number;
  }
  return batch;
}

export function ownMessagesAt(asks, t, config) {
  const roots = new Map();
  const mine = asks.filter((a) => tsMs(a.ts) < t).sort((a, b) => Number(a.ts) - Number(b.ts));
  for (const a of mine) if (!a.threadTs) roots.set(a.ts, { ts: a.ts, user: config.user, text: a.text, replies: [] });
  for (const a of mine) {
    if (!a.threadTs) continue;
    if (!roots.has(a.threadTs)) roots.set(a.threadTs, { ts: a.threadTs, user: 'other', text: '', replies: [] });
    roots.get(a.threadTs).replies.push({ ts: a.ts, user: config.user, text: a.text, thread_ts: a.threadTs });
  }
  return { [config.channel]: [...roots.values()] };
}

export function replayConfig(config, channel = config.channel) {
  const copy = JSON.parse(JSON.stringify(config));
  const layout = copy.layouts?.[channel];
  if (layout) layout.groups = layout.groups.map((g, i) => ({ team: g.team, subteam: g.subteam ?? `SGROUP${i}` }));
  return copy;
}

const actionRefs = (a) => [a.pr].flat();
const kindOf = (a) => {
  if (a.kind !== 'send' && a.kind !== 'hold') return a.kind;
  const text = a.args?.message ?? a.message ?? '';
  return text.includes(NUDGE_PHRASE) ? 'nudge' : REPING.test(text) ? 'reping' : 'post';
};

export function replayMoment({ t, models, asks, config, ctx }) {
  const prs = batchAt(models, t, ctx);
  try {
    const plan = buildPlan({ prs, history: ownMessagesAt(asks, t, config), config, now: new Date(t) });
    return { plan, batch: prs.length };
  } catch (e) {
    return { error: e.message, batch: prs.length, plan: { actions: [] } };
  }
}

function absentReason(model, t, login) {
  if (!model) return 'no timeline saved';
  if (model.createdAt > t) return 'not opened yet';
  const state = stateAt(model, t);
  if (state !== 'OPEN') return state.toLowerCase();
  if (draftAt(model, t)) return 'draft (not in the search)';
  if (model.author !== login) return `authored by ${model.author}, not in the user's search`;
  return 'not in the batch';
}

export const originOf = (asks) => asks.map((a) => /(https?:\/\/[^/\s|>]+)\/[^/\s|>]+\/[^/\s|>]+\/pull\/\d+/.exec(a.text)?.[1]).find(Boolean) ?? '';

export function windowStarts(times, gap = GAP_MS) {
  const sorted = [...times].sort((a, b) => a - b);
  const starts = [];
  sorted.forEach((t, i) => { if (i === 0 || t - sorted[i - 1] > gap) starts.push(t); });
  return (t) => starts.filter((s) => s <= t).at(-1);
}

export function classifyAsks({ asks, models, config, login, required, repos, teams = {} }) {
  const scope = (a) => prRefs(a.text).filter((r) => repos.includes(r.split('#')[0]));
  const messages = asks.filter((a) => a.kind !== 'fyi' && scope(a).length).sort((a, b) => Number(a.ts) - Number(b.ts));
  const origin = originOf(asks);
  const bots = new Set(['cursor', ...Object.values(models).flatMap((m) => m.events.filter((e) => e.type === 'review' && e.bot).map((e) => e.login))]);
  const authors = [login, ...(config.botAuthors ?? DEFAULT_BOTS).map((a) => a.replace(/^app\//, ''))];
  const ctx = { login, authors, required, origin, teams, bots };
  const startOf = windowStarts(messages.map((m) => tsMs(m.ts)));
  const askedAt = new Map();
  for (const a of messages) for (const r of scope(a)) askedAt.set(r, [...(askedAt.get(r) ?? []), { t: tsMs(a.ts), threadTs: a.threadTs }]);
  const userRows = [];
  const raw = [];
  const episodes = new Map();
  const owners = new Map();
  const done = [];
  for (const a of messages) {
    const t = tsMs(a.ts);
    const res = replayMoment({ t, models, asks, config: { readySince: iso(startOf(t)), ...config }, ctx });
    const byPr = new Map();
    for (const act of res.plan.actions) for (const r of actionRefs(act)) byPr.set(r, [...(byPr.get(r) ?? []), act]);
    const named = new Set(scope(a));
    for (const ref of named) {
      const acts = byPr.get(ref) ?? [];
      const sent = acts.find((x) => x.kind === 'send');
      const held = acts.find((x) => x.kind === 'hold');
      const skip = acts.find((x) => x.kind === 'skip');
      const need = acts.find((x) => x.kind === 'needs-reply');
      const owner = acts.find((x) => x.kind === 'needs-owner');
      const prior = (askedAt.get(ref) ?? []).filter((x) => x.t < t).length;
      let outcome;
      let reason = '';
      if (sent) { outcome = 'script sends'; reason = kindOf(sent); }
      else if (held) { outcome = 'script holds'; reason = held.reason; }
      else if (need) { outcome = 'script replies'; reason = 'needs-reply'; }
      else if (owner) { outcome = 'script needs owner'; reason = owner.reason; }
      else if (skip) { outcome = 'script skips'; reason = skip.reason; }
      else { outcome = 'not in plan'; reason = absentReason(models[ref], t, login); }
      userRows.push({ ask_ts: a.ts, ask_time: localParts(t, config.timezone ?? 'UTC').local, pr: ref, user_ask_index: prior + 1, in_thread: Boolean(a.threadTs), plan_thread: sent ? Boolean(sent.args.thread_ts) : '', scripted: Boolean(a.scripted), predates_record: Boolean(models[ref] && models[ref].createdAt < startOf(t)), outcome, reason, error: res.error ?? '' });
      const open = episodes.get(ref);
      if (open) { done.push({ ...open, askedLater: true, lag_h: round((t - open.t) / 3600000) }); episodes.delete(ref); }
    }
    for (const act of res.plan.actions) {
      if (act.kind === 'needs-owner' && !named.has(act.pr) && !owners.has(act.pr)) {
        const later = (askedAt.get(act.pr) ?? []).find((x) => x.t > t);
        owners.set(act.pr, { pr: act.pr, at: localParts(t, config.timezone ?? 'UTC').local, reason: act.reason, predatesRecord: Boolean(models[act.pr] && models[act.pr].createdAt < startOf(t)), askedLater: Boolean(later), lag_h: later ? round((later.t - t) / 3600000) : null });
      }
      if (act.kind !== 'send' && act.kind !== 'hold') continue;
      for (const ref of actionRefs(act)) {
        if (named.has(ref)) continue;
        const later = (askedAt.get(ref) ?? []).find((x) => x.t > t);
        raw.push({ ask_ts: a.ts, pr: ref, kind: kindOf(act), held: act.kind === 'hold', asked_later_h: later ? round((later.t - t) / 3600000) : null });
        if (!episodes.has(ref)) episodes.set(ref, { pr: ref, t, predatesRecord: Boolean(models[ref] && models[ref].createdAt < startOf(t)), at: localParts(t, config.timezone ?? 'UTC').local, kind: kindOf(act), held: act.kind === 'hold', message: act.args?.message ?? act.message });
      }
    }
  }
  for (const e of episodes.values()) done.push({ ...e, askedLater: false, lag_h: null });
  const extras = done.map((e) => {
    const model = models[e.pr];
    const approval = model?.events.find((x) => x.type === 'review' && x.state === 'APPROVED' && !x.bot && x.login !== model.author && x.t > e.t);
    const after = (types) => model?.events.find((x) => types.includes(x.type) && x.t > e.t);
    return { ...e, final: after(['merged']) ? 'merged' : after(['closed']) ? 'closed' : 'open', human_approval_min: approval ? round((approval.t - e.t) / 60000) : null, asked_within_7d: e.askedLater && e.lag_h * 3600000 <= WEEK_MS };
  });
  return { userRows, extras, owners: [...owners.values()], raw, moments: messages.length };
}

export function summarize({ userRows, extras, owners = [], raw, moments }) {
  const count = (xs, key) => xs.reduce((m, x) => ({ ...m, [key(x)]: (m[key(x)] ?? 0) + 1 }), {});
  const skip = userRows.filter((r) => r.outcome === 'script skips');
  const absent = userRows.filter((r) => r.outcome === 'not in plan');
  const fresh = extras.filter((e) => !e.predatesRecord);
  const late = fresh.filter((e) => e.askedLater);
  return {
    moments, userAsks: userRows.length,
    userSentByOutcome: count(userRows, (r) => r.outcome),
    scriptSendsKind: count(userRows.filter((r) => r.outcome === 'script sends'), (r) => r.reason),
    skipReasons: count(skip, (r) => r.reason), notInPlanReasons: count(absent, (r) => r.reason), holdReasons: count(userRows.filter((r) => r.outcome === 'script holds'), (r) => r.reason.split(' (')[0]),
    scriptOnlyEpisodes: fresh.length, scriptOnlyPredatesRecord: extras.length - fresh.length, scriptOnlyRaw: raw.length,
    scriptOnlyByKind: count(fresh, (e) => e.kind), scriptOnlyHeld: fresh.filter((e) => e.held).length,
    scriptOnlyAskedLater: late.length, scriptOnlyNeverAsked: fresh.length - late.length, medianLagH: round(median(late.map((e) => e.lag_h))),
    scriptOnlyFinal: count(fresh.filter((e) => !e.askedLater), (e) => e.final),
    scriptOnlyNeedsOwner: owners.length, scriptOnlyNeedsOwnerPredatingRecord: owners.filter((o) => o.predatesRecord).length,
    userAsksPredatingRecord: userRows.filter((r) => r.predates_record).length,
    errors: userRows.filter((r) => r.error).length,
  };
}

const CSV_COLS = ['ask_ts', 'ask_time', 'pr', 'user_ask_index', 'in_thread', 'plan_thread', 'scripted', 'predates_record', 'outcome', 'reason'];
const cell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const toCsv = (rows, cols = CSV_COLS) => [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n';

const run = promisify(execFile);

async function listAuthored(repo, author, since, until) {
  const out = [];
  for (let after = ''; ; ) {
    const args = ['api', 'graphql', '-f', 'query=query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{number}}}}', '-f', `q=repo:${repo} author:${author} is:pr created:${since}..${until}`, ...(after ? ['-f', `after=${after}`] : [])];
    const { search } = JSON.parse(execFileSync('gh', args, { encoding: 'utf8' })).data;
    if (search.issueCount > 1000) console.error(`pinger-replay: ${repo} has ${search.issueCount} matches and a search returns at most 1000; narrow --since and --until`);
    out.push(...search.nodes.filter((n) => n?.number).map((n) => `${repo}#${n.number}`));
    if (!search.pageInfo.hasNextPage) return out;
    after = search.pageInfo.endCursor;
  }
}

function budget() {
  return JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', 'query=query{rateLimit{remaining resetAt}}'], { encoding: 'utf8' })).data.rateLimit;
}

export async function awaitBudget(min = 800, read = budget, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  for (let left = read(); left.remaining < min; left = read()) await sleep(Math.max(Date.parse(left.resetAt) - Date.now(), 0) + 5000);
}

async function fetchMissing(refs, ghDir, jobs) {
  const table = join(dirname(fileURLToPath(import.meta.url)), 'pinger-table.mjs');
  const todo = refs.filter((r) => !existsSync(join(ghDir, `${slug(r)}.json`)));
  let calls = 0;
  const failed = [];
  let sinceCheck = 0;
  const worker = async () => {
    for (let ref = todo.shift(); ref; ref = todo.shift()) {
      if (sinceCheck++ % 20 === 0) await awaitBudget();
      try {
        const { stdout } = await run('node', [table, '--fetch-one', ref, '--gh', ghDir]);
        calls += Number(stdout);
      } catch { failed.push(ref); }
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  return { calls, failed };
}

async function main(argv) {
  const opt = (k, d) => { const i = argv.indexOf(k); return i < 0 ? d : argv[i + 1]; };
  const asksPath = opt('--asks'); const ghDir = opt('--gh'); const out = opt('--out'); const configPath = opt('--config');
  if (!asksPath || !ghDir || !out || !configPath || !opt('--repos')) { console.error('usage: pinger-replay.mjs --asks asks.jsonl --gh dir --config ping.json --out dir --repos a/b,c/d [--author login] [--repo-dir dir] [--teams teams.json] [--fetch [--since YYYY-MM-DD --until YYYY-MM-DD --jobs n]]'); process.exit(2); }
  const config = replayConfig(JSON.parse(readFileSync(configPath, 'utf8')));
  const repos = opt('--repos').split(',');
  const asks = readJsonl(asksPath);
  const asked = [...new Set(asks.filter((a) => a.kind !== 'fyi').flatMap((a) => prRefs(a.text)).filter((r) => repos.includes(r.split('#')[0])))];
  mkdirSync(ghDir, { recursive: true }); mkdirSync(out, { recursive: true });
  let login = opt('--author');
  let fetched = { calls: 0, failed: [] };
  if (argv.includes('--fetch')) {
    const since = opt('--since', iso(Math.min(...asks.map((a) => tsMs(a.ts))) - 60 * 24 * 3600 * 1000).slice(0, 10)); const until = opt('--until', iso(Date.now()).slice(0, 10));
    login ??= JSON.parse(execFileSync('gh', ['api', 'user'], { encoding: 'utf8' })).login;
    await awaitBudget();
    const authors = [login, ...(config.botAuthors ?? DEFAULT_BOTS)];
    const authored = (await Promise.all(repos.flatMap((r) => authors.map((a) => listAuthored(r, a, since, until))))).flat();
    fetched = await fetchMissing([...new Set([...asked, ...authored])], ghDir, Number(opt('--jobs', 4)));
  }
  const models = {};
  for (const ref of readdirRefs(ghDir)) models[ref] = normalize(JSON.parse(readFileSync(join(ghDir, `${slug(ref)}.json`), 'utf8')));
  if (!login) { const by = {}; for (const r of asked) if (models[r]) by[models[r].author] = (by[models[r].author] ?? 0) + 1; login = Object.entries(by).sort((a, b) => b[1] - a[1])[0]?.[0]; }
  const required = Object.fromEntries(repos.map((r) => [r, requiredChecks(opt('--repo-dir'), r)]));
  const teams = opt('--teams') ? JSON.parse(readFileSync(opt('--teams'), 'utf8')) : {};
  const result = classifyAsks({ asks, models, config, login, required, repos, teams });
  const summary = summarize(result);
  writeFileSync(join(out, 'replay.json'), JSON.stringify({ summary, userRows: result.userRows, extras: result.extras, owners: result.owners }, null, 2));
  writeFileSync(join(out, 'replay-user-asks.csv'), toCsv(result.userRows));
  writeFileSync(join(out, 'replay-script-only.csv'), toCsv(result.extras, ['pr', 'at', 'kind', 'held', 'predatesRecord', 'askedLater', 'lag_h', 'final', 'human_approval_min']));
  console.log(JSON.stringify({ login, prs: Object.keys(models).length, ghCalls: fetched.calls, failedFetches: fetched.failed, summary }, null, 2));
  if (fetched.failed.length) process.exitCode = 1;
}

const readdirRefs = (dir) => readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5).replace('__', '/'));

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((e) => { console.error(`pinger-replay: ${e.message}`); process.exit(1); });
}
