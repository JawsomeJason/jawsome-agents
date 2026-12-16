#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PR_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const STACK_WORDS = /\bstack(ed)?\b|bottom to top|review in this order/i;
const HUMAN_STATES = new Set(['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED']);

export const QUERY = `query($o:String!,$r:String!,$n:Int!,$after:String){repository(owner:$o,name:$r){pullRequest(number:$n){
number title createdAt isDraft state mergedAt closedAt baseRefName headRefName author{__typename login}
commits(last:40){totalCount nodes{commit{oid committedDate checkSuites(first:15){totalCount nodes{checkRuns(first:50){totalCount nodes{name status conclusion startedAt completedAt}}}}}}}
timelineItems(first:100,after:$after,itemTypes:[READY_FOR_REVIEW_EVENT,CONVERT_TO_DRAFT_EVENT,PULL_REQUEST_REVIEW,REVIEW_DISMISSED_EVENT,PULL_REQUEST_COMMIT,HEAD_REF_FORCE_PUSHED_EVENT,MERGED_EVENT,CLOSED_EVENT,REOPENED_EVENT,REVIEW_REQUESTED_EVENT,REVIEW_REQUEST_REMOVED_EVENT]){
pageInfo{hasNextPage endCursor}
nodes{__typename ... on ReadyForReviewEvent{createdAt} ... on ConvertToDraftEvent{createdAt} ... on HeadRefForcePushedEvent{createdAt}
... on MergedEvent{createdAt} ... on ClosedEvent{createdAt} ... on ReopenedEvent{createdAt}
... on PullRequestReview{submittedAt state author{__typename login}}
... on ReviewDismissedEvent{createdAt previousReviewState review{author{login}}}
... on ReviewRequestedEvent{createdAt requestedReviewer{__typename ... on User{login} ... on Team{slug}}}
... on ReviewRequestRemovedEvent{createdAt requestedReviewer{__typename ... on User{login} ... on Team{slug}}}
... on PullRequestCommit{commit{oid committedDate}}}}
reviewThreads(first:100){nodes{isResolved comments(first:50){nodes{createdAt author{login}}}}}}}}`;

export const readJsonl = (path) =>
  readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

export const prRefs = (text) => [...new Set([...text.matchAll(PR_URL)].map((m) => `${m[1]}#${m[2]}`))];
export const slug = (ref) => ref.replace('/', '__');
const ms = (ts) => Math.round(Number(ts) * 1000);
const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};
const round = (x, d = 1) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d);

export function localParts(t, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', minute: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { weekday: p.weekday, hour: Number(p.hour), local: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}` };
}

export function requiredChecks(repoDir, repo) {
  if (!repoDir || !existsSync(repoDir)) return [];
  const name = repo.split('/')[1];
  const out = [];
  for (const f of readdirSync(repoDir).filter((x) => x.startsWith(`${name}.ruleset.`))) {
    const rules = JSON.parse(readFileSync(join(repoDir, f), 'utf8')).rules ?? [];
    for (const r of rules) if (r.type === 'required_status_checks') for (const c of r.parameters.required_status_checks) out.push(c.context);
  }
  return out;
}

export function normalize(raw) {
  const pr = raw.data.repository.pullRequest;
  const events = [];
  for (const n of pr.timelineItems.nodes) {
    switch (n.__typename) {
      case 'PullRequestCommit': events.push({ t: Date.parse(n.commit.committedDate), type: 'commit', oid: n.commit.oid }); break;
      case 'PullRequestReview':
        if (n.submittedAt) events.push({ t: Date.parse(n.submittedAt), type: 'review', state: n.state, login: n.author?.login ?? 'ghost', bot: n.author?.__typename === 'Bot' });
        break;
      case 'ReviewDismissedEvent': events.push({ t: Date.parse(n.createdAt), type: 'dismissed', previous: n.previousReviewState, login: n.review?.author?.login ?? 'ghost' }); break;
      case 'ReadyForReviewEvent': events.push({ t: Date.parse(n.createdAt), type: 'ready' }); break;
      case 'ConvertToDraftEvent': events.push({ t: Date.parse(n.createdAt), type: 'draft' }); break;
      case 'HeadRefForcePushedEvent': events.push({ t: Date.parse(n.createdAt), type: 'push' }); break;
      case 'MergedEvent': events.push({ t: Date.parse(n.createdAt), type: 'merged' }); break;
      case 'ClosedEvent': events.push({ t: Date.parse(n.createdAt), type: 'closed' }); break;
      case 'ReopenedEvent': events.push({ t: Date.parse(n.createdAt), type: 'reopened' }); break;
      case 'ReviewRequestedEvent':
      case 'ReviewRequestRemovedEvent': {
        const who = n.requestedReviewer;
        if (who) events.push({ t: Date.parse(n.createdAt), type: n.__typename === 'ReviewRequestedEvent' ? 'requested' : 'unrequested', login: who.login, slug: who.slug });
        break;
      }
    }
  }
  events.sort((a, b) => a.t - b.t);
  const commits = pr.commits.nodes.map((c) => ({
    oid: c.commit.oid,
    t: Date.parse(c.commit.committedDate),
    runs: c.commit.checkSuites.nodes.flatMap((s) => s.checkRuns.nodes),
    truncated: c.commit.checkSuites.totalCount > 15 || c.commit.checkSuites.nodes.some((s) => s.checkRuns.totalCount > 50),
  })).sort((a, b) => a.t - b.t);
  return {
    number: pr.number, title: pr.title, author: pr.author?.login ?? 'ghost', createdAt: Date.parse(pr.createdAt),
    base: pr.baseRefName, head: pr.headRefName,
    state: pr.state, events, commits,
    threads: (pr.reviewThreads?.nodes ?? []).map((th) => ({ resolved: th.isResolved, comments: th.comments.nodes.map((c) => ({ t: Date.parse(c.createdAt), login: c.author?.login })) })),
  };
}

export function draftAt(pr, t) {
  const flips = pr.events.filter((e) => e.type === 'ready' || e.type === 'draft');
  const openedAsDraft = flips[0]?.type === 'ready';
  const last = flips.filter((e) => e.t <= t).pop();
  return last ? last.type === 'draft' : openedAsDraft;
}

export function checksAt(pr, t, required) {
  const head = pr.commits.filter((c) => c.t <= t).pop();
  if (!head || head.truncated) return { green: null, state: 'unknown', failing: [], pending: [], usedRequired: false };
  const byName = new Map();
  for (const r of head.runs) {
    const at = r.startedAt ? Date.parse(r.startedAt) : Infinity;
    if (at === Infinity) { if (!byName.has(r.name)) byName.set(r.name, { at, run: { ...r, completedAt: null } }); }
    else if (at <= t && (!byName.has(r.name) || byName.get(r.name).at === Infinity || at >= byName.get(r.name).at)) byName.set(r.name, { at, run: r });
  }
  const runs = [...byName.values()].map((x) => x.run);
  const requiredRuns = runs.filter((r) => required.includes(r.name));
  const used = requiredRuns.length ? requiredRuns : runs;
  const seen = new Set(pr.commits.flatMap((c) => c.runs.map((r) => r.name)));
  const notStarted = requiredRuns.length ? required.filter((n) => seen.has(n) && !runs.some((r) => r.name === n)) : [];
  const done = (r) => r.completedAt && Date.parse(r.completedAt) <= t;
  const bad = (r) => ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED'].includes(r.conclusion);
  const failing = used.filter((r) => done(r) && bad(r)).map((r) => r.name);
  const pending = [...used.filter((r) => !done(r)).map((r) => r.name), ...notStarted];
  const state = !used.length ? 'unknown' : failing.length ? 'failing' : pending.length ? 'pending' : 'green';
  return { green: used.length ? state === 'green' : null, state, failing, pending, usedRequired: requiredRuns.length > 0 };
}

const humanReviews = (pr) => pr.events.filter((e) => e.type === 'review' && !e.bot && e.login !== pr.author && HUMAN_STATES.has(e.state));

export function responseAfter(pr, t) {
  const first = humanReviews(pr).find((e) => e.t > t);
  const approval = humanReviews(pr).find((e) => e.t > t && e.state === 'APPROVED');
  const min = (e) => (e ? round((e.t - t) / 60000) : null);
  return { by: first?.login ?? '', state: first?.state ?? '', min: min(first), approvalBy: approval?.login ?? '', approvalMin: min(approval) };
}

export function shapeOf(ask, prs, models) {
  if (prs.length === 1) return 'single';
  const heads = new Map(prs.map((r) => [r, models[r]?.head]));
  const chained = prs.some((r) => prs.some((o) => o !== r && models[r] && heads.get(o) && models[r].base === heads.get(o)));
  return chained || STACK_WORDS.test(ask.text) ? 'stack' : 'batch';
}

export function buildRows({ asks, threads, models, repos, tz = 'America/New_York', required = {} }) {
  const byRoot = new Map(threads.map((t) => [t.ts, t]));
  const asked = asks.filter((a) => a.kind !== 'fyi').map((a) => ({ a, prs: prRefs(a.text).filter((r) => repos.includes(r.split('#')[0])) })).filter((x) => x.prs.length);
  asked.sort((x, y) => Number(x.a.ts) - Number(y.a.ts));
  const seen = new Map();
  const rows = [];
  for (const { a, prs } of asked) {
    const t = ms(a.ts);
    const inThread = Boolean(a.threadTs);
    const thread = byRoot.get(a.threadTs ?? a.ts);
    const replies = thread?.replies ?? [];
    const shape = shapeOf(a, prs, models);
    prs.forEach((ref, i) => {
      const pr = models[ref];
      const prev = seen.get(ref) ?? [];
      const last = prev[prev.length - 1];
      const lp = localParts(t, tz);
      const chk = pr ? checksAt(pr, t, required[ref.split('#')[0]] ?? []) : { green: null, state: 'unknown', failing: [], pending: [] };
      const resp = pr ? responseAfter(pr, t) : { by: '', state: '', min: null, approvalBy: '', approvalMin: null };
      const sinceLast = last && pr ? pr.events.filter((e) => e.t > last.t && e.t <= t && ['commit', 'push', 'dismissed', 'review'].includes(e.type) && !(e.type === 'review' && (e.bot || e.login === pr.author))) : [];
      const hand = replies.filter((r) => r.hand);
      const others = replies.filter((r) => !r.hand && !r.scripted && !r.self);
      rows.push({
        ask_ts: a.ts, ask_time_local: lp.local, weekday: lp.weekday, hour: lp.hour, scripted: Boolean(a.scripted), in_thread: inThread,
        shape, stack_pos: shape === 'single' ? '' : i + 1, pr: ref, title: pr?.title ?? '', pr_author: pr?.author ?? '',
        draft_at_ask: pr ? draftAt(pr, t) : null, green_at_ask: chk.green, checks_state: chk.state, failing_at_ask: chk.failing.join(' '), pending_at_ask: chk.pending.join(' '),
        ask_index: prev.length + 1, prev_ask_ms: last ? last.t : '', nudge_gap_h: last ? round((t - last.t) / 3600000) : '',
        change_since_prev_ask: last ? sinceLast.length > 0 : '', double_toplevel: Boolean(last && !last.inThread && !inThread),
        answered_by: resp.by, answer_state: resp.state, first_review_min: resp.min, first_approval_by: resp.approvalBy, first_approval_min: resp.approvalMin,
        dismissed_after_ask: pr ? pr.events.filter((e) => e.type === 'dismissed' && e.previous === 'APPROVED' && e.t > t).length : null,
        thread_replies: replies.length, thread_repliers: [...new Set(others.map((r) => r.u))].join(' '),
        hand_typed_in_thread: hand.length, hand_typed_sample: hand[0]?.t ?? '',
        thread_feedback_on_format: replies.some((r) => r.feedback),
      });
      seen.set(ref, [...prev, { t, inThread }]);
    });
  }
  const asksPer = new Map();
  for (const r of rows) asksPer.set(r.pr, (asksPer.get(r.pr) ?? 0) + 1);
  for (const r of rows) {
    const pr = models[r.pr];
    const approvals = pr ? humanReviews(pr).filter((e) => e.state === 'APPROVED').length : 0;
    r.asks_total_for_pr = asksPer.get(r.pr);
    r.approvals_total = approvals;
    r.asks_per_approval = approvals ? round(asksPer.get(r.pr) / approvals, 2) : '';
  }
  return rows;
}

const pct = (n, d) => (d ? round((100 * n) / d) : null);
function group(rows, key) {
  const m = new Map();
  for (const r of rows) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
  return m;
}
function stat(rs) {
  const answered = rs.filter((r) => r.first_review_min != null);
  const approved = rs.filter((r) => r.first_approval_min != null);
  return {
    n: rs.length, answered_pct: pct(answered.length, rs.length), within_4h_pct: pct(rs.filter((r) => r.first_review_min != null && r.first_review_min <= 240).length, rs.length),
    within_24h_pct: pct(rs.filter((r) => r.first_review_min != null && r.first_review_min <= 1440).length, rs.length),
    median_first_review_min: round(median(answered.map((r) => r.first_review_min))), median_first_approval_min: round(median(approved.map((r) => r.first_approval_min))),
  };
}

export function observe(rows, models) {
  const first = rows.filter((r) => r.ask_index === 1 && r.draft_at_ask !== true);
  const out = {};
  out.stackedVsSingle = Object.fromEntries([...group(first, (r) => r.shape)].map(([k, v]) => [k, stat(v)]));
  out.stackByPosition = Object.fromEntries([...group(first.filter((r) => r.shape === 'stack'), (r) => (r.stack_pos >= 3 ? '3+' : String(r.stack_pos)))].map(([k, v]) => [k, stat(v)]));
  out.byWeekday = Object.fromEntries([...group(first, (r) => r.weekday)].map(([k, v]) => [k, stat(v)]));
  const band = (h) => (h < 8 ? 'before 08' : h < 12 ? '08-11' : h < 15 ? '12-14' : h < 18 ? '15-17' : '18+');
  out.byHourBand = Object.fromEntries([...group(first, (r) => band(r.hour))].map(([k, v]) => [k, stat(v)]));

  const bots = new Set(Object.values(models).flatMap((pr) => pr.events.filter((e) => e.type === 'review' && e.bot).map((e) => e.login)));
  const dismissals = [];
  for (const [ref, pr] of Object.entries(models)) {
    const byMinute = group(pr.events.filter((e) => e.type === 'dismissed' && e.previous === 'APPROVED' && !bots.has(e.login)), (e) => Math.floor(e.t / 60000));
    for (const evs of byMinute.values()) {
      const t = evs[0].t;
      const who = new Set(evs.map((e) => e.login));
      const next = rows.find((r) => r.pr === ref && ms(r.ask_ts) > t);
      const back = pr.events.find((e) => e.type === 'review' && e.state === 'APPROVED' && who.has(e.login) && e.t > t);
      const askT = next ? ms(next.ask_ts) : null;
      dismissals.push({ pr: ref, reviewers: [...who].join(' '), dismissed_at: new Date(t).toISOString(), reask_gap_h: askT ? round((askT - t) / 3600000) : null, reapproval_h: back ? round((back.t - t) / 3600000) : null, reapproved_before_reask: Boolean(back && (!askT || back.t < askT)), reapproval_after_reask_h: askT && back && back.t >= askT ? round((back.t - askT) / 3600000) : null });
    }
  }
  const near = dismissals.filter((d) => d.reask_gap_h != null && d.reask_gap_h <= 72);
  out.dismissedApprovals = {
    count: dismissals.length, reasked_within_72h: near.length, reapproved_before_any_reask: dismissals.filter((d) => d.reapproved_before_reask).length,
    median_reask_gap_h: round(median(near.map((d) => d.reask_gap_h))), median_reapproval_after_reask_h: round(median(near.map((d) => d.reapproval_after_reask_h))),
    reapproved_after_reask: near.filter((d) => d.reapproval_after_reask_h != null).length, items: dismissals,
  };

  const nudges = rows.filter((r) => r.ask_index > 1);
  const gapBand = (g) => (g < 2 ? '<2h' : g < 8 ? '2-8h' : g < 24 ? '8-24h' : '>=24h');
  const answeredBefore = (r) => { const pr = models[r.pr]; return pr ? humanReviews(pr).some((e) => e.t > r.prev_ask_ms && e.t <= ms(r.ask_ts)) : false; };
  out.nudges = {
    count: nudges.length, firstAsks: stat(first),
    byGap: Object.fromEntries([...group(nudges, (r) => gapBand(r.nudge_gap_h))].map(([k, v]) => [k, stat(v)])),
    afterReview: stat(nudges.filter(answeredBefore)), withoutReview: stat(nudges.filter((r) => !answeredBefore(r))),
    withChange: stat(nudges.filter((r) => r.change_since_prev_ask === true)), withoutChange: stat(nudges.filter((r) => r.change_since_prev_ask === false)),
    scripted: stat(nudges.filter((r) => r.scripted)), hand: stat(nudges.filter((r) => !r.scripted)),
    helped: nudges.filter((r) => !answeredBefore(r)).map((r) => ({ pr: r.pr, at: r.ask_time_local, waited_h: r.nudge_gap_h, review_min_after_nudge: r.first_review_min, by: r.answered_by, scripted: r.scripted })),
  };
  out.byAsker = { scripted: stat(first.filter((r) => r.scripted)), hand: stat(first.filter((r) => !r.scripted)) };
  const red = rows.filter((r) => r.checks_state === 'failing');
  const pending = rows.filter((r) => r.checks_state === 'pending');
  const scriptedRows = rows.filter((r) => r.scripted);
  out.doublePing = {
    toplevelRepeats: rows.filter((r) => r.double_toplevel).length, toplevelRepeatsNoChange: rows.filter((r) => r.double_toplevel && r.change_since_prev_ask === false).length,
    repeatsNoChangeAnywhere: rows.filter((r) => r.ask_index > 1 && r.change_since_prev_ask === false).length,
  };
  out.redCheckAsks = {
    failing: red.length, pending: pending.length, unknown: rows.filter((r) => r.checks_state === 'unknown').length, ofRows: rows.length,
    failingByAsker: { scripted: red.filter((r) => r.scripted).length, hand: red.filter((r) => !r.scripted).length },
    scriptedRows: { rows: scriptedRows.length, failing: red.filter((r) => r.scripted).length, pending: pending.filter((r) => r.scripted).length, unknown: scriptedRows.filter((r) => r.checks_state === 'unknown').length },
    draftAsks: rows.filter((r) => r.draft_at_ask === true).length,
    failingRows: red.map((r) => ({ pr: r.pr, at: r.ask_time_local, scripted: r.scripted, failing: r.failing_at_ask })),
    pendingRows: pending.map((r) => ({ pr: r.pr, at: r.ask_time_local, scripted: r.scripted, pending: r.pending_at_ask })),
  };
  const askedPrs = new Set(rows.map((r) => r.pr));
  const approvedPrs = [...askedPrs].filter((p) => models[p] && humanReviews(models[p]).some((e) => e.state === 'APPROVED'));
  const approvals = approvedPrs.reduce((n, p) => n + humanReviews(models[p]).filter((e) => e.state === 'APPROVED').length, 0);
  out.asksPerApproval = {
    asks: rows.length, distinctPrs: askedPrs.size, prsWithHumanApproval: approvedPrs.length, humanApprovals: approvals,
    asksPerHumanApproval: approvals ? round(rows.filter((r) => approvedPrs.includes(r.pr)).length / approvals, 2) : null,
    asksPerApprovedPr: approvedPrs.length ? round(rows.filter((r) => approvedPrs.includes(r.pr)).length / approvedPrs.length, 2) : null,
    handTypedRepeats: rows.filter((r) => !r.scripted && r.ask_index > 1).length, scriptedRepeats: rows.filter((r) => r.scripted && r.ask_index > 1).length,
  };
  out.format = { threadsAskingForFormatChange: rows.filter((r) => r.thread_feedback_on_format).length };
  return out;
}

const COLS = ['ask_ts', 'ask_time_local', 'weekday', 'hour', 'scripted', 'in_thread', 'shape', 'stack_pos', 'pr', 'title', 'pr_author', 'draft_at_ask', 'green_at_ask', 'checks_state', 'failing_at_ask', 'pending_at_ask', 'ask_index', 'asks_total_for_pr', 'nudge_gap_h', 'change_since_prev_ask', 'double_toplevel', 'answered_by', 'answer_state', 'first_review_min', 'first_approval_by', 'first_approval_min', 'approvals_total', 'asks_per_approval', 'dismissed_after_ask', 'thread_replies', 'thread_repliers', 'hand_typed_in_thread', 'hand_typed_sample', 'thread_feedback_on_format'];
const cell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const toCsv = (rows) => [COLS.join(','), ...rows.map((r) => COLS.map((c) => cell(r[c])).join(','))].join('\n') + '\n';

export function fetchPr(ref, ghDir, run = (args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 << 20 })) {
  const [repo, number] = ref.split('#');
  const [o, r] = repo.split('/');
  let calls = 0;
  let after = '';
  let raw;
  for (;;) {
    const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-F', `o=${o}`, '-F', `r=${r}`, '-F', `n=${number}`, ...(after ? ['-F', `after=${after}`] : [])];
    const page = JSON.parse(run(args));
    calls++;
    if (!raw) raw = page;
    else raw.data.repository.pullRequest.timelineItems.nodes.push(...page.data.repository.pullRequest.timelineItems.nodes);
    const info = page.data.repository.pullRequest.timelineItems.pageInfo;
    if (!info.hasNextPage) break;
    after = info.endCursor;
  }
  writeFileSync(join(ghDir, `${slug(ref)}.json`), JSON.stringify(raw));
  return calls;
}

function main(argv) {
  const opt = (k, d) => { const i = argv.indexOf(k); return i < 0 ? d : argv[i + 1]; };
  if (argv.includes('--fetch-one')) { mkdirSync(opt('--gh'), { recursive: true }); console.log(fetchPr(opt('--fetch-one'), opt('--gh'))); return; }
  const asksPath = opt('--asks'); const threadsPath = opt('--threads'); const ghDir = opt('--gh'); const out = opt('--out');
  if (!asksPath || !ghDir || !out) { console.error('usage: pinger-table.mjs --asks asks.jsonl [--threads threads.jsonl] --gh dir --out dir [--repo-dir dir] [--config file] [--repos a/b,c/d] [--fetch [--refresh]]'); process.exit(2); }
  const config = opt('--config') ? JSON.parse(readFileSync(opt('--config'), 'utf8')) : {};
  const tz = config.timezone ?? 'America/New_York';
  mkdirSync(ghDir, { recursive: true }); mkdirSync(out, { recursive: true });
  const asks = readJsonl(asksPath);
  const named = [...new Set(asks.flatMap((a) => prRefs(a.text)).map((r) => r.split('#')[0]))];
  const repos = opt('--repos') ? opt('--repos').split(',') : config.repos ?? named;
  const threads = threadsPath && existsSync(threadsPath) ? readJsonl(threadsPath) : [];
  const refs = [...new Set(asks.filter((a) => a.kind !== 'fyi').flatMap((a) => prRefs(a.text)).filter((r) => repos.includes(r.split('#')[0])))];
  let ghCalls = 0;
  const failed = [];
  if (argv.includes('--fetch')) for (const ref of refs) if (argv.includes('--refresh') || !existsSync(join(ghDir, `${slug(ref)}.json`))) { try { ghCalls += fetchPr(ref, ghDir); } catch { failed.push(ref); } }
  const models = {};
  for (const ref of refs) { const p = join(ghDir, `${slug(ref)}.json`); if (existsSync(p)) models[ref] = normalize(JSON.parse(readFileSync(p, 'utf8'))); }
  const repoDir = opt('--repo-dir');
  const required = Object.fromEntries(repos.map((r) => [r, requiredChecks(repoDir, r)]));
  const rows = buildRows({ asks, threads, models, repos, tz, required });
  writeFileSync(join(out, 'table.csv'), toCsv(rows));
  const obs = observe(rows, models);
  writeFileSync(join(out, 'observations.json'), JSON.stringify(obs, null, 2));
  console.log(JSON.stringify({ rows: rows.length, prsInAsks: refs.length, prsWithTimeline: Object.keys(models).length, ghCalls, failedFetches: failed, csv: join(out, 'table.csv'), observations: join(out, 'observations.json') }, null, 2));
  if (failed.length) { console.error(`pinger-table: ${failed.length} pull requests could not be read`); process.exitCode = 1; }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
