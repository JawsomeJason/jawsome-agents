#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const file = process.env.FAKE_ORCA_STATE;
const state = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2).filter((a) => a !== '--json');
appendFileSync(`${file}.log`, `${args.join(' ')}\n`);
const flag = (name) => args[args.indexOf(name) + 1];
const say = (doc) => {
  writeFileSync(file, JSON.stringify(state, null, 2));
  process.stdout.write(JSON.stringify(doc));
  process.exit(doc.ok === false ? 1 : 0);
};
const key = args.slice(0, 2).join(' ');

if (key === 'orchestration worker-list') {
  const run = args.includes('--run') ? flag('--run') : null;
  say({ ok: true, result: { workers: state.workers.filter((w) => !run || w.runId === run), page: { nextCursor: null } } });
}
if (key === 'worktree list') say({ ok: true, result: { worktrees: state.worktrees } });
if (key === 'worktree current') say({ ok: true, result: { worktree: state.worktrees.find((w) => w.id === state.current) } });
if (key === 'worktree set') {
  const w = state.worktrees.find((x) => `id:${x.id}` === flag('--worktree'));
  w.parentWorktreeId = flag('--parent-worktree').replace(/^id:/, '');
  say({ ok: true, result: { worktree: w } });
}
if (key === 'host list') say({ ok: true, result: { hosts: state.hosts } });
if (key === 'project setups') {
  const env = flag('--environment');
  if (state.unreachable?.includes(env)) say({ ok: false, error: { code: 'remote_runtime_unavailable', message: 'no answer' } });
  say({ ok: true, result: { setups: state.setups[env] ?? [] } });
}
if (args[0] === 'skills') {
  process.stdout.write(`# ${args[2] ?? 'orca'} guide\nUse the orchestration verbs: worker-start, send, reply, ask, worker-release. Pass --environment local on starts here.\n`);
  process.exit(0);
}
if (key === 'orchestration reply' && state.replyFails) say({ ok: false, error: { code: 'terminal_not_found', message: `Terminal for ${flag('--id')} is gone; send to dispatch:${state.replyFails} instead.` } });
if (['orchestration ask', 'orchestration send', 'orchestration reply', 'orchestration worker-release', 'orchestration check', 'orchestration task-update'].includes(key)) {
  if (key === 'orchestration worker-release') {
    const w = state.workers.find((x) => x.dispatchId === flag('--dispatch'));
    if (w) w.terminalState = 'released';
  }
  say({ ok: true, result: { accepted: key } });
}
if (key === 'orchestration worker-start') say({ ok: true, result: { dispatchId: 'ctx_000000000001', state: 'ready' } });
if (key === 'orchestration run-current') say({ ok: true, result: { run: { id: state.run } } });
say({ ok: false, error: { code: 'unknown_command', message: args.join(' ') } });
