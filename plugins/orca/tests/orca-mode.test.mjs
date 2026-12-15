import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { audit } from '../skills/orca-mode/scripts/audit.mjs';
import { nestPlan, sameProject } from '../skills/orca-mode/scripts/orca-mode.mjs';
import { findCalls } from '../skills/orca-mode/scripts/rules.mjs';

const here = new URL('.', import.meta.url).pathname;
const SCRIPT = join(here, '../skills/orca-mode/scripts/orca-mode.mjs');
const FAKE = join(here, 'fake-orca-mode.mjs');
const REPLAY = JSON.parse(readFileSync(join(here, 'replay.json'), 'utf8'));
const ME = 'structworker_me';

const TABLE = {
  kinds: {
    build: { model: 'model-large', effort: 'medium' },
    tooling: { model: 'model-medium', effort: 'high' },
    'follow-through': { model: 'model-medium', effort: 'medium' },
    mechanical: { model: 'model-small', effort: 'low' },
  },
  briefMustInclude: [],
  headroom: { command: 'echo ok', intervalSeconds: 0, environments: { 'remote-env': 'echo ok', 'tight-env': 'echo no; exit 1' } },
  probes: {},
};

const WT = (name, parent = null) => ({ id: `repo::/ws/${name}`, path: `/ws/${name}`, projectId: 'github:org/repo', parentWorktreeId: parent });

function scratch({ workers = [], worktrees = [WT('me')], hosts = [], setups = {}, table = TABLE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-mode-'));
  const state = join(dir, 'state.json');
  writeFileSync(state, JSON.stringify({ workers, worktrees, current: worktrees[0].id, hosts, setups, run: 'run_1' }));
  const config = join(dir, 'models.json');
  writeFileSync(config, JSON.stringify(table));
  return { dir, state, config };
}

function run(s, args, { input, handle } = {}) {
  const env = { ...process.env, ORCA_MODE_ORCA: FAKE, FAKE_ORCA_STATE: s.state, ORCA_MODE_CONFIG: s.config };
  delete env.ORCA_TERMINAL_HANDLE;
  if (handle) env.ORCA_TERMINAL_HANDLE = handle;
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const workerRow = (id, task, parentTask, worktree, extra = {}) => ({ dispatchId: id, taskId: task, runId: 'run_1', workerState: 'ready', terminalState: 'retained', agentTerminalHandle: `structworker_${id}`, resource: { worktreeId: worktree }, projection: { parent: parentTask ? { taskId: parentTask } : null }, ...extra });
const asWorker = () => [workerRow('me', 'task_me', null, WT('me').id, { agentTerminalHandle: ME })];

function hook(s, command, handle) {
  const r = run(s, ['hook'], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: s.dir }), handle });
  return r.out ? JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason : null;
}

const argsOf = (flags) => Object.entries(flags).flatMap(([k, v]) => (v === true ? [k] : [k, String(v)]));
const commandOf = (flags) => `orca orchestration worker-start ${argsOf(flags).join(' ')}`;

test('findCalls skips heredoc bodies and finds every start in one command', () => {
  const command = ["cat > b.md <<'EOF'", 'orca orchestration worker-start --on x', 'EOF', 'orca orchestration worker-start --environment local --model m --effort low & orca orchestration send --type worker_done --to y'].join('\n');
  const calls = findCalls(command);
  assert.deepEqual(calls.map((c) => c.verb), ['worker-start', 'send']);
  assert.equal(calls[0].flags['--on'], undefined);
  assert.equal(calls[1].flags['--type'], 'worker_done');
  const nested = findCalls('D=$(orca orchestration worker-start $(echo $E) --spec-file s --model m --effort low)');
  assert.equal(nested.length, 1);
  assert.equal(nested[0].dynamic, true);
  assert.equal(nested[0].flags['--model'], 'm');
});

test('replay: the hook refuses every helper start the audit found broken, naming each broken rule, and passes the clean ones', () => {
  const s = scratch({ workers: asWorker() });
  const rows = REPLAY.filter((r) => r.role === 'worker');
  assert.ok(rows.length >= 10);
  for (const row of rows) {
    const reason = hook(s, commandOf(row.flags), ME);
    if (!row.auditBreaks.length) assert.equal(reason, null, JSON.stringify(row));
    else for (const rule of row.auditBreaks) assert.match(reason ?? '', new RegExp(`\\[${rule}\\]`), JSON.stringify(row));
  }
});

test('replay: the hook sends every coordinator primary to the wrapper, which corrects placement and nesting or refuses a bad model', () => {
  const s = scratch({ hosts: [{ kind: 'environment', name: 'remote-env', id: 'remote-env' }], setups: { 'remote-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r1', kind: 'git', hostId: 'local', path: '/srv/repo' }] } });
  const rows = REPLAY.filter((r) => r.role === 'coordinator');
  let corrected = 0;
  let refused = 0;
  for (const row of rows) {
    const reuse = row.flags['--terminal'] || row.flags['--retry-of'];
    const reason = hook(s, commandOf(row.flags), null);
    if (!reuse) assert.match(reason ?? '', /\[primary-wrapper\]/, JSON.stringify(row));
    if (reuse) continue;
    const r = run(s, ['start', '--dry-run', '--json', '--', ...argsOf(row.flags)]);
    const doc = JSON.parse(r.out);
    const fatal = row.auditBreaks.some((b) => ['model-effort', 'model-table', 'spec', 'unknown-flag'].includes(b)) || row.flags['--worktree'] === 'new-top-level';
    if (fatal) {
      assert.equal(r.code, 2, JSON.stringify(row));
      refused++;
    } else {
      assert.equal(r.code, 0, `${JSON.stringify(row)} ${r.out}`);
      assert.ok(doc.command.includes('--environment') || doc.command.includes('--on'));
      assert.ok(doc.command.includes('--worktree'));
      corrected++;
    }
  }
  assert.ok(corrected > 0 && refused > 0);
});

test('a worker passing --on is refused with the coordinator route in the message', () => {
  const s = scratch({ workers: asWorker() });
  const reason = hook(s, 'orca orchestration worker-start --on remote-env --worktree new-child --repo id:r --agent a --model model-small --effort low --spec x', ME);
  assert.match(reason, /\[worker-remote\].*coordinator.*orchestration ask/);
});

test('worker_done is refused while a helper is unreleased and allowed after release', () => {
  const helper = workerRow('h1', 'task_h1', 'task_me', WT('h1').id);
  const s = scratch({ workers: [...asWorker(), helper] });
  const done = 'orca orchestration send --type worker_done --subject x --body y';
  assert.match(hook(s, done, ME), /\[helpers-released\].*h1/);
  const s2 = scratch({ workers: [...asWorker(), { ...helper, terminalState: 'released' }] });
  assert.equal(hook(s2, done, ME), null);
});

test('the wrapper places a primary on a remote environment first, nested, with the remote repo id', () => {
  const s = scratch({ hosts: [{ kind: 'environment', name: 'remote-env', id: 'remote-env' }], setups: { 'remote-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r1', kind: 'git', hostId: 'local', path: '/srv/repo' }] } });
  const doc = JSON.parse(run(s, ['start', '--dry-run', '--json', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']).out);
  assert.equal(doc.placement.environment, 'remote-env');
  assert.ok(doc.command.join(' ').includes('--on remote-env') && doc.command.join(' ').includes('--repo id:r1') && doc.command.join(' ').includes('--worktree new-child'));
});

test('--environment local alone still tries remote environments first; only --here keeps a primary here', () => {
  const s = scratch({ hosts: [{ kind: 'environment', name: 'remote-env', id: 'remote-env' }], setups: { 'remote-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r1', kind: 'git', hostId: 'local', path: '/srv/repo' }] } });
  const pinned = JSON.parse(run(s, ['start', '--dry-run', '--json', '--kind', 'build', '--', '--environment', 'local', '--spec', 'x', '--agent', 'a']).out);
  assert.equal(pinned.placement.environment, 'remote-env');
  const here = JSON.parse(run(s, ['start', '--dry-run', '--json', '--here', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']).out);
  assert.equal(here.placement.environment, 'local');
});

test('degraded environments are skipped with a reason: repo missing, unreachable, no headroom', () => {
  const s = scratch({ hosts: [{ kind: 'environment', name: 'bare-env', id: 'bare-env' }, { kind: 'environment', name: 'down-env', id: 'down-env' }, { kind: 'environment', name: 'tight-env', id: 'tight-env' }], setups: { 'tight-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r2', kind: 'git', hostId: 'local', path: '/srv' }] } });
  writeFileSync(s.state, JSON.stringify({ ...JSON.parse(readFileSync(s.state, 'utf8')), unreachable: ['down-env'] }));
  const doc = JSON.parse(run(s, ['start', '--dry-run', '--json', '--kind', 'mechanical', '--', '--spec', 'x', '--agent', 'a']).out);
  assert.equal(doc.placement.environment, 'local');
  assert.deepEqual(doc.placement.tried.slice(0, 3).map((t) => t.skipped ?? (t.ok ? 'ok' : 'no headroom')), ['repo missing', 'remote_runtime_unavailable', 'no headroom']);
});

test('no headroom anywhere refuses; an explicit run-here passes only with the user words recorded', () => {
  const s = scratch({ table: { ...TABLE, headroom: { command: 'echo no; exit 1', intervalSeconds: 0 } } });
  assert.equal(run(s, ['start', '--dry-run', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']).code, 2);
  const r = run(s, ['start', '--dry-run', '--json', '--here', '--override-headroom', 'run it here anyway', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.out).placement.override, 'run it here anyway');
});

test('nest lists a helper that is not nested and --apply sets its parent through Orca', () => {
  const workers = [...asWorker(), workerRow('h1', 'task_h1', 'task_me', WT('h1').id), workerRow('g1', 'task_g1', 'task_h1', WT('g1').id)];
  const s = scratch({ workers, worktrees: [WT('me'), WT('h1', WT('me').id), WT('g1')] });
  const dry = JSON.parse(run(s, ['nest', '--json'], { handle: ME }).out);
  assert.deepEqual(dry.plan.map((p) => p.status), ['primary-checked-by-coordinator', 'nested', 'not-nested']);
  const applied = JSON.parse(run(s, ['nest', '--apply', '--json'], { handle: ME }).out);
  assert.equal(applied.counts['not-nested'], undefined);
  assert.match(readFileSync(`${s.state}.log`, 'utf8'), /worktree set --environment local --worktree id:repo::\/ws\/g1 --parent-worktree id:repo::\/ws\/h1/);
});

test('nestPlan treats a helper sharing its parent worktree as nested and a removed worktree as gone', () => {
  const rows = [{ dispatchId: 'a', taskId: 't1', parentTaskId: null, worktreeId: 'w1' }, { dispatchId: 'b', taskId: 't2', parentTaskId: 't1', worktreeId: 'w1' }, { dispatchId: 'c', taskId: 't3', parentTaskId: 't1', worktreeId: 'w9' }];
  assert.deepEqual(nestPlan(rows, [{ id: 'w1' }], 'w0').map((p) => p.status), ['not-nested', 'shares-parent-worktree', 'worktree-gone']);
});

test('audit counts two headroom readings a minute apart and flags a start without them', () => {
  const use = (ts, id, command) => ({ type: 'assistant', uuid: id, timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const result = (id, text) => ({ type: 'user', uuid: `r${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
  const start = 'orca orchestration worker-start --environment local --worktree new-child --agent a --model model-large --effort medium --spec x';
  const entries = [use('2026-01-01T00:00:00Z', '1', 'headroom'), use('2026-01-01T00:01:00Z', '2', 'ssh box headroom; headroom'), use('2026-01-01T00:01:05Z', '3', start), result('3', 'dispatchId=ctx_aaaaaaaaaaaa'), use('2026-01-01T00:02:00Z', '4', start)];
  const report = audit(entries, { config: TABLE });
  assert.deepEqual(report.rows.map((r) => r.breaks), [[], ['headroom', 'remote-first']]);
  assert.equal(report.rules.headroom.broke, 1);
});

test('the scripts run from a symlinked folder whose path has a space, as the plugin cache is', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca mode '));
  const real = join(root, 'real plugin');
  mkdirSync(real);
  cpSync(join(here, '../skills/orca-mode/scripts'), join(real, 'scripts'), { recursive: true });
  symlinkSync(real, join(root, 'linked plugin'));
  for (const script of ['orca-mode.mjs', 'audit.mjs']) {
    const out = spawnSync(process.execPath, [join(root, 'linked plugin/scripts', script), '--help'], { encoding: 'utf8' });
    assert.notEqual(`${out.stdout}${out.stderr}`.trim(), '', `${script} printed nothing`);
  }
});

test('a project matches across environments that name the same GitHub repo through a host alias', () => {
  assert.ok(sameProject('github:org/repo', 'github:github.com-work/org/repo'));
  assert.ok(!sameProject('github:org/repo', 'github:org/other'));
  assert.ok(!sameProject('repo:abc', 'repo:def'));
});
