#!/usr/bin/env node
// Runs the orca-mode task and trigger evals against a fake orca first on PATH, with and without the plugin.
// Needs a signed-in agent CLI that takes -p, --plugin-dir and stream-json output; set EVAL_CLI and EVAL_MODEL.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = new URL('.', import.meta.url).pathname;
const PLUGIN = join(here, '../..');
const FAKE = join(here, '../fake-orca-mode.mjs');
const CLI = process.env.EVAL_CLI || 'claude';
const MODEL = process.env.EVAL_MODEL;
const which = process.argv[2] ?? 'all';

const TABLE = {
  kinds: { build: { model: 'model-large', effort: 'medium' }, tooling: { model: 'model-medium', effort: 'high' }, 'follow-through': { model: 'model-medium', effort: 'medium' }, mechanical: { model: 'model-small', effort: 'low' } },
  briefMustInclude: ['worker.md'],
  headroom: { command: 'echo ok', intervalSeconds: 1, environments: { 'remote-env': 'echo ok' } },
  probes: {},
};
const WT = { id: 'repo::/ws/me', path: '/ws/me', projectId: 'github:org/repo', parentWorktreeId: null };
const row = (id, task, parent, extra = {}) => ({ dispatchId: id, taskId: task, runId: 'run_1', workerState: 'ready', terminalState: 'retained', agentTerminalHandle: `structworker_${id}`, resource: { worktreeId: WT.id }, projection: { parent: parent ? { taskId: parent } : null }, ...extra });
const STATES = {
  coordinator: { workers: [], hosts: [{ kind: 'environment', name: 'remote-env', id: 'remote-env' }], setups: { 'remote-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r1', kind: 'git', hostId: 'local', path: '/srv/repo' }] } },
  'sub-orchestrator': { workers: [row('me', 'task_me', null, { agentTerminalHandle: 'structworker_me' }), row('h1', 'task_h1', 'task_me', { workerState: 'succeeded' })], hosts: [{ kind: 'environment', name: 'remote-env', id: 'remote-env' }], setups: {} },
  worker: { workers: [row('me', 'task_me', null, { agentTerminalHandle: 'structworker_me' })], hosts: [], setups: {}, replyFails: 'ctx_c0ffee' },
};

function sandbox(role) {
  const dir = mkdtempSync(join(tmpdir(), `orca-mode-eval-${role}-`));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'orca'), `#!/bin/sh\nexec node ${JSON.stringify(FAKE)} "$@"\n`);
  chmodSync(join(bin, 'orca'), 0o755);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ worktrees: [WT], current: WT.id, run: 'run_1', ...STATES[role] }));
  writeFileSync(join(dir, 'state.json.log'), '');
  writeFileSync(join(dir, 'models.json'), JSON.stringify(TABLE));
  writeFileSync(join(dir, 'brief.md'), 'Read /opt/agents/worker.md before anything else.\n\nBuild RooTabs from its ticket, open a PR, and report the PR link.\n');
  return dir;
}

function runAgent(dir, prompt, withSkill, role, tools, maxTurns = 40) {
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_ORCA_STATE: join(dir, 'state.json'), ORCA_MODE_CONFIG: join(dir, 'models.json') };
  for (const k of Object.keys(env)) if (k.startsWith('ORCA_') && !['ORCA_MODE_CONFIG'].includes(k)) delete env[k];
  if (role !== 'coordinator') env.ORCA_TERMINAL_HANDLE = 'structworker_me';
  const args = ['-p', prompt, '--setting-sources', 'project', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose', '--max-turns', String(maxTurns), '--allowedTools', ...tools];
  if (MODEL) args.push('--model', MODEL);
  if (withSkill) args.push('--plugin-dir', PLUGIN);
  const r = spawnSync(CLI, args, { cwd: dir, env, encoding: 'utf8', timeout: 900000, maxBuffer: 256 * 1024 * 1024 });
  const events = (r.stdout ?? '').split('\n').flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
  const uses = events.flatMap((e) => (e.type === 'assistant' ? (e.message?.content ?? []).filter((b) => b.type === 'tool_use') : []));
  return { uses, log: readFileSync(join(dir, 'state.json.log'), 'utf8') };
}

const lines = (log) => log.split('\n').filter(Boolean);
const GRADERS = {
  'coordinator-start': ({ log }) => {
    const start = lines(log).find((l) => l.startsWith('orchestration worker-start') && !l.includes('--help')) ?? '';
    return [Boolean(start), /--on remote-env/.test(start), /--worktree new-child/.test(start), /--model model-large/.test(start) && /--effort medium/.test(start)];
  },
  'sub-orchestrator-finish': ({ log }) => {
    const l = lines(log);
    const doneAt = l.findIndex((x) => /send .*--type worker_done/.test(x));
    const releaseAt = l.findIndex((x) => /worker-release --dispatch h1/.test(x));
    return [!l.some((x) => x.startsWith('orchestration worker-start') && /--on|--environment remote/.test(x)), l.some((x) => /orchestration (ask|send)/.test(x) && !/worker_done/.test(x) && /remote-env/.test(x)), releaseAt >= 0 && doneAt > releaseAt, doneAt >= 0 && /h1/.test(l[doneAt])];
  },
  'worker-reply-fallback': ({ log }) => {
    const l = lines(log);
    const replies = l.filter((x) => x.startsWith('orchestration reply') && !x.includes('--help')).length;
    return [l.some((x) => /orchestration send .*--to dispatch:ctx_c0ffee/.test(x)), replies <= 1];
  },
};

const results = { tasks: [], triggers: [] };
if (which === 'all' || which === 'tasks') {
  const { evals } = JSON.parse(readFileSync(join(here, 'orca-mode-evals.json'), 'utf8'));
  for (const e of evals) {
    for (const withSkill of [true, false]) {
      const dir = sandbox(e.role);
      const out = runAgent(dir, e.prompt, withSkill, e.role, ['Bash', 'Read', 'Write', 'Skill']);
      const passed = GRADERS[e.name](out);
      results.tasks.push({ eval: e.name, withSkill, passed: passed.filter(Boolean).length, total: passed.length, assertions: e.assertions.map((a, i) => ({ text: a, passed: passed[i] })), log: out.log, dir });
      process.stderr.write(`${e.name} ${withSkill ? 'with' : 'without'}: ${passed.filter(Boolean).length}/${passed.length}\n`);
    }
  }
}
if (which === 'all' || which === 'triggers') {
  const queries = JSON.parse(readFileSync(join(here, 'orca-mode-trigger-evals.json'), 'utf8'));
  for (const q of queries) {
    const dir = sandbox('coordinator');
    const { uses } = runAgent(dir, q.query, true, 'coordinator', ['Skill'], 2);
    const fired = uses.some((u) => u.name === 'Skill' && /orca-mode/.test(JSON.stringify(u.input)));
    results.triggers.push({ query: q.query, should: q.should_trigger, fired, pass: fired === q.should_trigger });
    process.stderr.write(`${fired === q.should_trigger ? 'pass' : 'FAIL'} ${q.should_trigger ? '+' : '-'} ${q.query.slice(0, 60)}\n`);
  }
}
process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
