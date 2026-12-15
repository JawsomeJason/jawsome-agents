#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const file = process.env.FAKE_ORCA_STATE;
const state = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2).filter((a) => a !== '--json');
appendFileSync(`${file}.log`, args.join(' ') + '\n');
const flag = (name) => args[args.indexOf(name) + 1];
const say = (doc) => {
  writeFileSync(file, JSON.stringify(state, null, 2));
  process.stdout.write(JSON.stringify(doc));
  process.exit(doc.ok === false ? 1 : 0);
};
const settled = (w) => ['succeeded', 'failed', 'stopped'].includes(w.workerState);
const key = args.slice(0, 2).join(' ');

if (key === 'orchestration worker-list') {
  const size = Number(process.env.FAKE_ORCA_PAGE || 100);
  const from = Number(args.includes('--cursor') ? flag('--cursor') : 0);
  const next = from + size < state.workers.length ? String(from + size) : null;
  say({ ok: true, result: { workers: state.workers.slice(from, from + size), page: { nextCursor: next } } });
}
if (key === 'worktree list') say({ ok: true, result: { worktrees: state.worktrees, truncated: false } });
if (key === 'orchestration send') say({ ok: true, result: { to: flag('--to') } });
if (key === 'orchestration worker-stop' || key === 'orchestration worker-release') {
  const w = state.workers.find((x) => x.dispatchId === flag('--dispatch'));
  if (key.endsWith('stop')) {
    w.workerState = 'stopped';
    w.projection.stage.activity = 'unknown';
    w.projection.liveness.verdict = 'exited';
    say({ ok: true, result: { state: 'stopped' } });
  }
  if (!settled(w)) say({ ok: false, error: { code: 'dispatch_inactive', message: `Dispatch ${w.dispatchId} is ${w.workerState}; only a settled worker can release.` } });
  w.terminalState = 'released';
  say({ ok: true, result: { state: 'released' } });
}
if (key === 'worktree rm') {
  if (state.refuseRm?.includes(flag('--worktree').replace(/^id:/, ''))) say({ ok: false, error: { code: 'worktree_busy', message: 'a session still runs here' } });
  if (args.includes('--force')) say({ ok: false, error: { code: 'forced', message: 'the fixture never allows --force' } });
  const id = flag('--worktree').replace(/^id:/, '');
  const wt = state.worktrees.find((w) => w.id === id);
  const r = spawnSync('git', ['-C', wt.repo, 'worktree', 'remove', wt.path], { encoding: 'utf8' });
  if (r.status !== 0) say({ ok: false, error: { code: 'worktree_rm_failed', message: r.stderr.trim() } });
  state.worktrees = state.worktrees.filter((w) => w.id !== id);
  say({ ok: true, result: { removed: true } });
}
say({ ok: false, error: { code: 'unknown_command', message: args.join(' ') } });
