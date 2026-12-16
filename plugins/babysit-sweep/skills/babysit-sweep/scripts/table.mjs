#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const key = (row) => `${row.repo}#${row.number}`;
const link = (row) => `[${key(row)}](${row.url})`;
const names = (row) => row.failingChecks.map((c) => c.name).join(', ');

export function needsOf(row) {
  const approved = row.reviewDecision === 'APPROVED';
  switch (row.verdict) {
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

export function ordered(rows) {
  const done = new Set();
  const out = [];
  const byNumber = new Map(rows.map((r) => [`${r.repo}#${r.number}`, r]));
  const place = (row) => {
    if (done.has(key(row))) return;
    done.add(key(row));
    const parent = row.stackParent && byNumber.get(`${row.repo}#${row.stackParent}`);
    if (parent) place(parent);
    out.push(row);
  };
  rows.forEach(place);
  return out;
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

export function render(rows, previous = {}) {
  const list = ordered(rows);
  const head = '| Pull request | State | Verdict | Waiting on | Needs |\n| --- | --- | --- | --- | --- |';
  const body = list.map((row) => {
    const { who, what } = needsOf(row);
    const stack = row.stackParent ? ` (on #${row.stackParent})` : '';
    return `| ${link(row)}${stack} | ${row.draft ? 'draft' : 'ready'} | ${row.verdict} | ${who} | ${what} |`;
  });
  const diff = changes(previous, rows);
  return [`# Pull requests that need something`, '', head, ...body, '', ...(diff.length ? ['## Since the last sweep', '', ...diff.map((l) => `- ${l}`), ''] : [])].join('\n');
}

const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {});

function main(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    if (!['--in', '--state', '--out'].includes(argv[i])) throw new Error(`unexpected argument ${argv[i]}`);
    if (argv[i + 1] === undefined) throw new Error(`${argv[i]} needs a value`);
    opt[argv[i].slice(2)] = argv[++i];
  }
  const text = opt.in ? readFileSync(opt.in, 'utf8') : readFileSync(0, 'utf8');
  const { prs } = JSON.parse(text);
  const table = render(prs, opt.state ? read(opt.state) : {});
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
