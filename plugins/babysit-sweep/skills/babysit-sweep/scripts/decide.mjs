#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const LANES = {
  'update-branch': 'script', 'rerun-held': 'script', 'rerun-failed': 'script', 'approve-expected': 'script',
  restack: 'model', 'resolve-conflict': 'model', 'fix-ci': 'model', 'fix-upstream': 'model', 'answer-threads': 'model',
  review: 'owner', 'accept-visual': 'owner', 'ready-or-merge': 'owner', 'draft-conflict': 'owner', stuck: 'owner', 'held-by-upstream': 'owner', 'host-blocked': 'owner',
};
// Only kinds that try to fix something count toward the round stop; merging the base in again is no failed attempt.
const ROUNDED = new Set(['fix-ci', 'fix-upstream', 'resolve-conflict', 'answer-threads', 'rerun-failed', 'approve-expected']);

export const prId = (row) => `${row.repo}#${row.number}`;
const urlsOf = (checks) => {
  const urls = checks.map((c) => c.url).filter(Boolean);
  return urls.length ? { urls } : {};
};
export const keyOf = (pr, headSha, kind, fingerprint) => `${pr}@${headSha}:${kind}${fingerprint ? `:${fingerprint}` : ''}`;

/** The checks a sweep counts as red or waiting, and the ignored ones that wait on the owner. */
export function splitChecks(checks, { checks: mode = 'all', ignoreChecks = [] } = {}) {
  const ignored = checks.filter((c) => ignoreChecks.includes(c.name));
  const counted = checks.filter((c) => !ignoreChecks.includes(c.name) && (mode === 'all' || c.required));
  return { counted, ignored };
}

/** Parents before children, so a stack's root is acted on first. */
export function ordered(rows) {
  const byId = new Map(rows.map((r) => [prId(r), r]));
  const done = new Set();
  const out = [];
  const place = (row) => {
    if (done.has(prId(row))) return;
    done.add(prId(row));
    const parent = row.stackParent && byId.get(`${row.repo}#${row.stackParent}`);
    if (parent) place(parent);
    out.push(row);
  };
  rows.forEach(place);
  return out;
}

export function decide(rows, ledger = [], config = {}) {
  const clusterSize = config.clusterSize ?? 3;
  const maxRounds = config.maxRounds ?? 3;
  const byId = new Map(rows.map((r) => [prId(r), r]));
  const parentOf = (r) => (r.stackParent ? byId.get(`${r.repo}#${r.stackParent}`) : undefined);
  const hasChild = new Set(rows.filter(parentOf).map((r) => prId(parentOf(r))));
  const rootOf = (r) => (parentOf(r) ? rootOf(parentOf(r)) : r);
  const results = new Map(ledger.map((e) => [e.key, e.result]));
  const tried = (key) => results.has(key) && results.get(key) !== 'skipped-moved';

  // Rule 1: one cause failing many pull requests on the same base is fixed once, upstream.
  const clusters = new Map();
  for (const row of rows) {
    for (const c of splitChecks(row.checks ?? [], config).counted) {
      if (c.bucket !== 'fail' || !c.fingerprint) continue;
      const id = `${row.repo}\0${row.base}\0${c.fingerprint}`;
      if (!clusters.has(id)) clusters.set(id, new Map());
      clusters.get(id).set(prId(row), row);
    }
  }
  const clustered = new Map(); // pr -> fingerprints held upstream
  const anchors = new Map(); // pr -> fingerprints it fixes upstream
  for (const [id, members] of clusters) {
    if (members.size < clusterSize) continue;
    const fp = id.split('\0')[2];
    const [first, ...rest] = [...members.values()].sort((a, b) => a.number - b.number);
    anchors.set(prId(first), [...(anchors.get(prId(first)) ?? []), fp]);
    for (const r of [first, ...rest]) clustered.set(prId(r), [...(clustered.get(prId(r)) ?? []), fp]);
  }

  const stale = (r) => r.verdict === 'conflict' || r.verdict === 'behind';
  const inStack = (r) => Boolean(r.stackParent) || hasChild.has(prId(r));
  const restack = new Map(); // root -> its stale members
  for (const r of rows.filter((x) => stale(x) && inStack(x))) {
    const root = prId(rootOf(r));
    restack.set(root, [...(restack.get(root) ?? []), prId(r)]);
  }

  const actions = [];
  for (const row of ordered(rows)) {
    const pr = prId(row);
    const add = (kind, why, extra = {}) => actions.push({ pr, headSha: row.headSha, lane: LANES[kind], kind, why, key: keyOf(pr, row.headSha, kind, extra.fingerprint), ...extra });
    const key = (kind, fp) => keyOf(pr, row.headSha, kind, fp);
    const { counted, ignored } = splitChecks(row.checks ?? [], config);
    const approved = row.reviewDecision === 'APPROVED';
    let held = false;

    for (const fp of anchors.get(pr) ?? []) add('fix-upstream', `the same failure hits ${clusterSize} or more pull requests on ${row.base}; fix it once on the base`, { fingerprint: fp });
    for (const fp of clustered.get(pr) ?? []) {
      if (!(anchors.get(pr) ?? []).includes(fp)) {
        add('held-by-upstream', `waits on the upstream fix for a failure shared with other pull requests on ${row.base}`, { fingerprint: fp });
        held = true;
      }
    }

    // Rule 2: a stack moves as one, from its root, never pull request by pull request.
    if (!held && restack.has(pr)) add('restack', `${restack.get(pr).join(', ')} behind or in conflict; restack the whole stack from its root`);
    if (!held && stale(row) && inStack(row)) held = true;
    else if (!held && row.verdict === 'conflict') {
      // Rule 3
      if (row.draft) add('draft-conflict', 'a draft conflicts with its base; the owner decides whether it is still wanted');
      else if (results.get(key('update-branch')) === 'failed') add('resolve-conflict', 'merging the base in failed at this head');
      else add('update-branch', 'merge the base branch in');
      held = true;
    } else if (!held && row.verdict === 'behind') {
      // Rule 4
      if (approved) add('ready-or-merge', 'approved but behind its base; a push dismisses the approval, so the owner decides');
      else add('update-branch', 'the base moved; merge it in');
      held = true;
    } else if (!held && row.verdict === 'ci-held') {
      // Rule 5: a rerun of the held runs starts the checks; "no checks" is never clean.
      if (!tried(key('rerun-held'))) add('rerun-held', 'no checks ran on this head while other pull requests have them; rerun the held workflow runs');
      held = true;
    }

    if (!held) {
      // Rule 6
      const shared = new Set(clustered.get(pr) ?? []);
      const failing = counted.filter((c) => c.bucket === 'fail' && !shared.has(c.fingerprint));
      const approval = (config.approvals ?? []).find((a) => a.repo === row.repo && failing.some((c) => c.name === a.check));
      const scripted = new Map(); // kind -> checks, each script action once per head
      const rest = [];
      const visual = [];
      for (const c of failing) {
        const kind = approval && c.name === approval.check ? 'approve-expected' : c.signature?.action;
        if (kind === 'approve-expected' && results.get(key(kind)) === 'failed') visual.push(c.name);
        else if (kind && !tried(key(kind)) && !(kind === 'update-branch' && inStack(row))) scripted.set(kind, [...(scripted.get(kind) ?? []), c]);
        else if (kind !== 'approve-expected') rest.push(c);
      }
      for (const [kind, cs] of scripted) {
        const why = kind === 'approve-expected' ? `post "${approval.comment}" when every failing snapshot belongs to a file this pull request changed` : cs.map((c) => c.signature.cause).join(' | ');
        add(kind, why, { checks: cs.map((c) => c.name), ...urlsOf(cs) });
      }
      if (rest.length) {
        const known = rest.filter((c) => c.signature).map((c) => `${c.name}: ${c.signature.cause}; ${c.signature.remedy}`);
        add('fix-ci', known.length ? known.join(' | ') : `fix ${rest.map((c) => c.name).join(', ')}`, { checks: rest.map((c) => c.name), ...urlsOf(rest) });
      }
      visual.push(...ignored.filter((c) => c.bucket !== 'pass').map((c) => c.name));
      if (visual.length) add('accept-visual', `only the owner can accept ${visual.join(', ')}`, { checks: visual });

      // Rule 7: a thread waits on the author when it is current and someone else spoke last.
      const open = (row.threads ?? []).filter((t) => !t.outdated && t.lastAuthor !== row.author);
      if (open.length) add('answer-threads', `answer ${open.length} unresolved thread${open.length === 1 ? '' : 's'}`);
    }

    // Rule 8: what only the owner or a reviewer can move.
    if (!actions.some((a) => a.pr === pr)) {
      const waiting = !counted.length || counted.some((c) => c.bucket !== 'pass');
      if (row.draft && !waiting) add('ready-or-merge', 'a green draft; mark it ready when you want review');
      else if (!row.draft && ['REVIEW_REQUIRED', 'CHANGES_REQUESTED'].includes(row.reviewDecision)) add('review', 'waits on a reviewer');
      else if (['BLOCKED', 'UNKNOWN'].includes(row.mergeStateStatus) || row.mergeable === 'UNKNOWN') {
        if (!waiting) add('host-blocked', 'the host blocks it for a reason the sweep cannot name');
      } else if (approved && !waiting) add('ready-or-merge', row.draft ? 'approved and green; mark it ready' : 'approved and green');
    }
  }

  // Rule 9: never repeat finished work, and stop a fix after maxRounds heads.
  return actions.flatMap((a) => {
    if (a.lane === 'owner') return [a];
    if (results.get(a.key) === 'done') return [];
    if (a.lane === 'model' && results.get(a.key) === 'failed') return [{ ...a, lane: 'owner', kind: 'stuck', why: `${a.kind} failed at this head; it needs a person or a new commit`, key: keyOf(a.pr, a.headSha, 'stuck', a.fingerprint) }];
    if (!ROUNDED.has(a.kind)) return [a];
    const series = `${a.pr}:${a.kind}${a.fingerprint ? `:${a.fingerprint}` : ''}`;
    const heads = new Set(ledger.filter((e) => ['done', 'failed'].includes(e.result) && `${e.pr}:${e.kind}${e.fingerprint ? `:${e.fingerprint}` : ''}` === series).map((e) => e.headSha));
    if (heads.size < maxRounds) return [a];
    return [{ ...a, lane: 'owner', kind: 'stuck', why: `${a.kind} ran at ${heads.size} heads and it still needs work`, key: keyOf(a.pr, a.headSha, 'stuck', a.fingerprint) }];
  });
}

export const readJson = (path, fallback) => (path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback);
export const readLedger = (path) => (path && existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function main(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--in', '--ledger', '--config'].includes(argv[i]) || argv[i + 1] === undefined) throw new Error('usage: decide.mjs --in <snapshot.json> [--ledger <ledger.jsonl>] [--config <config.json>]');
    opt[argv[i].slice(2)] = argv[i + 1];
  }
  const { prs } = JSON.parse(readFileSync(opt.in ?? 0, 'utf8'));
  console.log(JSON.stringify(decide(prs, readLedger(opt.ledger), readJson(opt.config, {})), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
