#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ordered, readLedger } from './decide.mjs';

export { ordered };

const key = (row) => `${row.repo}#${row.number}`;
const link = (row) => `[${key(row)}](${row.url})`;
const names = (row) => row.failingChecks.map((c) => c.name).join(', ');

export function needsOf(row) {
  const approved = row.reviewDecision === 'APPROVED';
  switch (row.verdict) {
    case 'ci-held': return { who: 'bot', what: 'rerun the workflow runs held for approval' };
    case 'conflict': return { who: 'bot', what: 'merge the base branch in and resolve the conflict' };
    case 'behind': return { who: 'bot', what: 'bring the base branch in' };
    case 'comments': return { who: 'bot', what: `answer ${row.unresolvedThreads || 'the'} unresolved thread${row.unresolvedThreads === 1 ? '' : 's'}${row.reviewDecision === 'CHANGES_REQUESTED' ? ' and the requested changes' : ''}` };
    case 'ci-failing': return { who: 'bot', what: `fix ${names(row)}` };
    case 'ci-pending': return { who: 'CI', what: 'finish running' };
    case 'waiting-review': return { who: 'reviewer', what: 'review' };
    case 'unknown': return { who: 'host', what: 'finish computing mergeability, or a rule blocks it' };
    default: return approved ? { who: 'owner', what: row.draft ? 'mark ready' : 'mark ready or merge' } : { who: 'reviewer', what: 'approve' };
  }
}

export function changes(previous, rows) {
  const now = new Map(rows.map((r) => [key(r), r]));
  const lines = [];
  for (const row of rows) {
    const before = previous[key(row)];
    if (before === undefined) lines.push(`new: ${link(row)} is ${row.verdict}`);
    else if (before !== row.verdict) lines.push(`changed: ${link(row)} went from ${before} to ${row.verdict}`);
  }
  for (const id of Object.keys(previous)) if (!now.has(id)) lines.push(`gone: ${id} is no longer open, or is a draft the sweep skips`);
  return lines;
}

const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** With actions, each row shows the lane that acts and what it needs; without, the verdict's plain reading. */
export function render(rows, previous = {}, actions, ledger = []) {
  const list = ordered(rows);
  const head = '| Pull request | State | Verdict | Waiting on | Needs |\n| --- | --- | --- | --- | --- |';
  const body = list.map((row) => {
    const mine = (actions ?? []).filter((a) => a.pr === key(row));
    const done = ledger.filter((e) => e.pr === key(row) && e.headSha === row.headSha).map((e) => `${e.kind} ${e.result}`);
    let who;
    let what;
    if (!actions) ({ who, what } = needsOf(row));
    else if (mine.length) [who, what] = [[...new Set(mine.map((a) => a.lane))].join(', '), mine.map((a) => `${a.kind}: ${a.why}`).join('; ')];
    else [who, what] = row.verdict === 'ci-pending' ? ['CI', 'finish running'] : ['nobody', 'nothing'];
    if (done.length) what += ` (at this head: ${done.join(', ')})`;
    const stack = row.stackParent ? ` (on #${row.stackParent})` : '';
    return `| ${link(row)}${stack} | ${row.draft ? 'draft' : 'ready'} | ${row.verdict} | ${cell(who)} | ${cell(what)} |`;
  });
  const diff = changes(previous, rows);
  return [`# Pull requests that need something`, '', head, ...body, '', ...(diff.length ? ['## Since the last sweep', '', ...diff.map((l) => `- ${l}`), ''] : [])].join('\n');
}

const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});

function main(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    if (!['--in', '--state', '--out', '--actions', '--ledger'].includes(argv[i])) throw new Error(`unexpected argument ${argv[i]}`);
    if (argv[i + 1] === undefined) throw new Error(`${argv[i]} needs a value`);
    opt[argv[i].slice(2)] = argv[++i];
  }
  const text = opt.in ? readFileSync(opt.in, 'utf8') : readFileSync(0, 'utf8');
  const { prs } = JSON.parse(text);
  const table = render(prs, opt.state ? read(opt.state) : {}, opt.actions ? read(opt.actions) : undefined, readLedger(opt.ledger));
  if (opt.state) writeFileSync(opt.state, JSON.stringify(Object.fromEntries(prs.map((r) => [key(r), r.verdict])), null, 2));
  if (opt.out) writeFileSync(opt.out, table);
  else console.log(table);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
