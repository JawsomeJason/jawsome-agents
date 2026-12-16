#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ordered } from './table.mjs';

const TARGETS = new Set(['conflict', 'behind']);

export function update(row) {
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' };
  try {
    execFileSync('gh', ['pr', 'update-branch', String(row.number), '-R', row.repo], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String(error.stderr ?? error.message).trim().split('\n')[0] };
  }
}

export function catchup(rows, { dryRun = false, approved = false, run = update } = {}) {
  const stuck = new Set();
  return ordered(rows).filter((r) => TARGETS.has(r.verdict)).map((row) => {
    const result = { pr: `${row.repo}#${row.number}` };
    if (row.stackParent && stuck.has(`${row.repo}#${row.stackParent}`)) return { ...result, action: 'skipped', why: 'its parent in the stack still needs a person' };
    if (row.reviewDecision === 'APPROVED' && !approved) return { ...result, action: 'skipped', why: 'a push dismisses its approval; pass --approved to update it anyway' };
    if (dryRun) return { ...result, action: 'would update' };
    const done = run(row);
    if (done.ok) return { ...result, action: 'updated' };
    stuck.add(result.pr);
    return { ...result, action: 'needs a person', why: done.reason };
  });
}

function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--') && a !== '--in'));
  const at = argv.indexOf('--in');
  const text = readFileSync(at >= 0 ? argv[at + 1] : 0, 'utf8');
  console.log(JSON.stringify(catchup(JSON.parse(text).prs, { dryRun: flags.has('--dry-run'), approved: flags.has('--approved') }), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
