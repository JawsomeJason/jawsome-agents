import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { audit } from '../skills/orca-mode/scripts/audit.mjs';
import { nestPlan, remoteSweepCommand, sameProject } from '../skills/orca-mode/scripts/orca-mode.mjs';
import { checkStart, findCalls } from '../skills/orca-mode/scripts/rules.mjs';
import { runStartWatch, watchChoices } from '../skills/orca-mode/scripts/watch.mjs';
import { SLICES, alive, freeBlock, freePortOutside, portsTable, serve, stopServers, wait } from './ports.mjs';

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

const WT = (name, parent = null) => ({ id: `repo::/ws/${name}`, path: `/ws/${name}`, projectId: 'github:org/repo', parentWorktreeId: parent, isMainWorktree: false });

function scratch({ workers = [], worktrees = [WT('me')], hosts = [], setups = {}, table = TABLE } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-mode-'));
  const state = join(dir, 'state.json');
  writeFileSync(state, JSON.stringify({ workers, worktrees, current: worktrees[0].id, hosts, setups, run: 'run_1' }));
  const config = join(dir, 'models.json');
  writeFileSync(config, JSON.stringify(table));
  return { dir, state, config };
}

const envOf = (s) => ({ ...process.env, ORCA_MODE_ORCA: FAKE, FAKE_ORCA_STATE: s.state, ORCA_MODE_CONFIG: s.config, ORCA_MODE_PORTS: join(s.dir, 'ports.json'), ORCA_MODE_WATCH_LOG: join(s.dir, 'start-watch.jsonl'), ORCA_BOTS_DIR: join(realpathSync(s.dir), 'bots'), ORCA_BOT_MODELS: join(s.dir, 'bot-models.json') });

function run(s, args, { input, handle, cwd } = {}) {
  const env = envOf(s);
  delete env.ORCA_TERMINAL_HANDLE;
  if (handle) env.ORCA_TERMINAL_HANDLE = handle;
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: 'utf8', env, cwd });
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

function botScratch(pick) {
  const s = scratch();
  const cwd = join(realpathSync(s.dir), 'bots', 'reviewer', 'sub');
  mkdirSync(cwd, { recursive: true });
  if (pick) writeFileSync(join(s.dir, 'bot-models.json'), JSON.stringify({ bots: { reviewer: pick } }));
  return { s, cwd };
}
const PICK = { name: 'Reviewer', model: 'model-pick', effort: 'xhigh', rule: 'r', runs: 1 };
const startDry = (s, cwd, ...args) => run(s, ['start', '--dry-run', '--json', ...args, '--', '--spec', 'x', '--agent', 'a'], { cwd });

test('a bot caller starts workers on its pick and the kind is ignored', () => {
  const { s, cwd } = botScratch(PICK);
  const doc = JSON.parse(startDry(s, cwd, '--kind', 'build').out);
  const cmd = doc.command.join(' ');
  assert.ok(cmd.includes('--model model-pick') && cmd.includes('--effort xhigh') && !cmd.includes('model-large'));
});

test('a bot caller passing a model or effort that differs from its pick is refused, naming Harness', () => {
  const { s, cwd } = botScratch(PICK);
  for (const extra of [['--model', 'model-large'], ['--effort', 'low']]) {
    const r = run(s, ['start', '--dry-run', '--json', '--', '--spec', 'x', '--agent', 'a', ...extra], { cwd });
    assert.equal(r.code, 2);
    const msg = JSON.parse(r.out).message;
    assert.ok(msg.includes('[bot-pick]') && msg.includes('model-pick') && msg.includes('Harness owns'));
  }
  const same = run(s, ['start', '--dry-run', '--json', '--', '--spec', 'x', '--agent', 'a', '--model', 'model-pick', '--effort', 'xhigh'], { cwd });
  assert.equal(same.code, 0);
});

test('a bot pick on the Fable model is refused', () => {
  const { s, cwd } = botScratch({ ...PICK, model: 'claude-fable-5-2' });
  const r = run(s, ['start', '--dry-run', '--json', '--', '--spec', 'x', '--agent', 'a'], { cwd });
  assert.equal(r.code, 2);
  assert.ok(JSON.parse(r.out).message.includes('[model-barred]'));
});

test('a caller outside the bots folder, or with no pick file, keeps the kind table', () => {
  const { s, cwd } = botScratch(PICK);
  const plain = JSON.parse(startDry(s, s.dir, '--kind', 'build').out);
  assert.ok(plain.command.join(' ').includes('--model model-large'));
  const noFile = botScratch(null);
  const missing = JSON.parse(startDry(noFile.s, noFile.cwd, '--kind', 'build').out);
  assert.ok(missing.command.join(' ').includes('--model model-large'));
  assert.equal(run(noFile.s, ['start', '--dry-run', '--json', '--', '--spec', 'x', '--agent', 'a', '--model', 'model-medium', '--effort', 'high'], { cwd: noFile.cwd }).code, 0);
});

test('the wrapper places a primary on a remote environment first, nested, with the remote repo id', () => {
  const s = scratch({ hosts: [{ kind: 'environment', name: 'remote-env', id: 'remote-env' }], setups: { 'remote-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r1', kind: 'git', hostId: 'local', path: '/srv/repo' }] } });
  const doc = JSON.parse(run(s, ['start', '--dry-run', '--json', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']).out);
  assert.equal(doc.placement.environment, 'remote-env');
  assert.ok(doc.command.join(' ').includes('--on remote-env') && doc.command.join(' ').includes('--repo id:r1') && doc.command.join(' ').includes('--worktree new-child'));
});

test('a start from a folder workspace finds its project through --repo and passes the remote repo id', () => {
  const folder = { id: 'folder:bot', path: '/bots/poteto', projectId: null, parentWorktreeId: null };
  const s = scratch({
    worktrees: [folder],
    hosts: [{ kind: 'environment', name: 'remote-env', id: 'remote-env' }],
    setups: {
      local: [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'L1', displayName: 'repo', kind: 'git', hostId: 'local', path: '/code/repo' }],
      'remote-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r1', kind: 'git', hostId: 'local', path: '/srv/repo' }],
    },
  });
  for (const repo of ['repo', 'id:L1']) {
    const doc = JSON.parse(run(s, ['start', '--dry-run', '--json', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a', '--repo', repo]).out);
    assert.equal(doc.placement.environment, 'remote-env', repo);
    assert.ok(doc.command.join(' ').includes('--repo id:r1'), doc.command.join(' '));
  }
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
  assert.equal(doc.placement.tried.length, 3);
  assert.deepEqual(doc.placement.tried.map((t) => t.skipped ?? (t.ok ? 'ok' : 'no headroom')), ['repo missing', 'remote_runtime_unavailable', 'no headroom']);
});

test('this machine never gates a start: a failing headroom command still places a primary here, with no local reading', () => {
  const s = scratch({ table: { ...TABLE, headroom: { command: 'echo no; exit 1', intervalSeconds: 0 } } });
  const r = run(s, ['start', '--dry-run', '--json', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']);
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.out);
  assert.equal(doc.placement.environment, 'local');
  assert.deepEqual(doc.placement.tried, []);
});

test('a remote that fails headroom is passed over for this machine; a named remote refuses unless the user words are recorded', () => {
  const s = scratch({ hosts: [{ kind: 'environment', name: 'tight-env', id: 'tight-env' }], setups: { 'tight-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r2', kind: 'git', hostId: 'local', path: '/srv' }] } });
  const open = JSON.parse(run(s, ['start', '--dry-run', '--json', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']).out);
  assert.equal(open.placement.environment, 'local');
  assert.deepEqual(open.placement.tried.map((t) => [t.environment, t.ok]), [['tight-env', false]]);
  const named = ['start', '--dry-run', '--json', '--kind', 'build'];
  assert.equal(run(s, [...named, '--', '--on', 'tight-env', '--spec', 'x', '--agent', 'a']).code, 2);
  const forced = run(s, [...named, '--override-headroom', 'use it anyway', '--', '--on', 'tight-env', '--spec', 'x', '--agent', 'a']);
  assert.equal(forced.code, 0);
  assert.equal(JSON.parse(forced.out).placement.override, 'use it anyway');
});

test('--here places on this machine without reading headroom, even with a remote that would pass', () => {
  const s = scratch({ hosts: [{ kind: 'environment', name: 'remote-env', id: 'remote-env' }], setups: { 'remote-env': [{ projectId: 'github:org/repo', setupState: 'ready', repoId: 'r1', kind: 'git', hostId: 'local', path: '/srv/repo' }] }, table: { ...TABLE, headroom: { command: 'echo no; exit 1', intervalSeconds: 0 } } });
  const doc = JSON.parse(run(s, ['start', '--dry-run', '--json', '--here', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']).out);
  assert.equal(doc.placement.environment, 'local');
  assert.deepEqual(doc.placement.tried, []);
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

test('audit counts two headroom readings a minute apart and flags a remote start without them, never a local one', () => {
  const use = (ts, id, command) => ({ type: 'assistant', uuid: id, timestamp: ts, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const result = (id, text) => ({ type: 'user', uuid: `r${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
  const start = 'orca orchestration worker-start --environment local --worktree new-child --agent a --model model-large --effort medium --spec x';
  const entries = [use('2026-01-01T00:00:00Z', '1', 'headroom'), use('2026-01-01T00:01:00Z', '2', 'ssh box headroom; headroom'), use('2026-01-01T00:01:05Z', '3', start), result('3', 'dispatchId=ctx_aaaaaaaaaaaa'), use('2026-01-01T00:02:00Z', '4', start), use('2026-01-01T00:03:00Z', '5', start.replace('--environment local', '--on box'))];
  const report = audit(entries, { config: TABLE });
  assert.deepEqual(report.rows.map((r) => r.breaks), [[], ['remote-first'], ['headroom']]);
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

const HAS_LSOF = !spawnSync('lsof', ['-v']).error;
const SLICE = SLICES.orcaMode;
const PORTS = portsTable(SLICE);
const lsofTest = { skip: HAS_LSOF ? false : 'lsof is not installed' };

afterEach(stopServers);

function runAsync(s, args) {
  const env = envOf(s);
  delete env.ORCA_TERMINAL_HANDLE;
  return new Promise((done) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('close', (code) => done({ code, out: out.trim() }));
  });
}

function worktreeDir(s, name) {
  const dir = join(s.dir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.git'), 'gitdir: elsewhere\n');
  return realpathSync(dir);
}

async function gone(pid) {
  for (let i = 0; i < 100 && alive(pid); i++) await wait(50);
  return !alive(pid);
}

test('two workers leasing at once get different ports, and a rerun gets its own port back', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const trees = Array.from({ length: 6 }, (_, i) => worktreeDir(s, `wt${i}`));
  const got = await Promise.all(trees.map((t) => runAsync(s, ['port', t])));
  const ports = got.map((g) => Number(g.out));
  assert.ok(got.every((g) => g.code === 0), JSON.stringify(got));
  assert.equal(new Set(ports).size, 6);
  assert.ok(ports.every((p) => p >= SLICE[0] && p <= SLICE[1]));
  const again = await Promise.all(trees.map((t) => runAsync(s, ['port', t])));
  assert.deepEqual(again.map((g) => Number(g.out)), ports);
});

test('a lease skips a port that is listening and a port leased to another worktree', lsofTest, async () => {
  const base = await freeBlock(SLICE, 3);
  const s = scratch({ table: { ...TABLE, ...portsTable(SLICE, [base, base + 2]) } });
  const [a, b] = [worktreeDir(s, 'a'), worktreeDir(s, 'b')];
  await serve(s.dir, base);
  assert.equal(run(s, ['port', a]).out.trim(), String(base + 1));
  assert.equal(run(s, ['port', b]).out.trim(), String(base + 2));
});

test('the default range is 6100 to 6199 when the table sets none', lsofTest, () => {
  const s = scratch();
  const port = Number(run(s, ['port', worktreeDir(s, 'a')]).out);
  assert.ok(port >= 6100 && port <= 6199);
});

test('release stops a server started in the worktree, spares one elsewhere, and frees the lease', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const [mine, other] = [worktreeDir(s, 'mine'), worktreeDir(s, 'other')];
  const myPort = Number(run(s, ['port', mine]).out);
  const otherPort = Number(run(s, ['port', other]).out);
  const mineServer = await serve(mine, myPort);
  const otherServer = await serve(other, otherPort);
  const out = JSON.parse(run(s, ['release', mine, '--json']).out);
  assert.deepEqual(out.stopped.map((r) => r.port), [myPort]);
  assert.deepEqual(out.freed, [{ path: mine, port: myPort }]);
  assert.ok(await gone(mineServer));
  assert.ok(alive(otherServer));
  const leases = JSON.parse(readFileSync(join(s.dir, 'ports.json'), 'utf8'));
  assert.deepEqual(Object.keys(leases), [other]);
});

test('the hook refuses worktree rm and worker_done while a server runs there, and names the release command', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const tree = worktreeDir(s, 'wt');
  const me = workerRow('me', 'task_me', null, `repo::${tree}`, { agentTerminalHandle: ME });
  const worktrees = [WT('coord'), { id: `repo::${tree}`, path: tree, projectId: 'github:org/repo', parentWorktreeId: WT('coord').id, isMainWorktree: false }];
  writeFileSync(s.state, JSON.stringify({ ...JSON.parse(readFileSync(s.state, 'utf8')), workers: [me], worktrees }));
  const pid = await serve(tree, Number(run(s, ['port', tree]).out));
  const rm = `orca worktree rm --worktree id:repo::${tree}`;
  const done = 'orca orchestration send --type worker_done --subject x --body y';
  assert.match(hook(s, rm, null), /\[servers-running\].*release /);
  assert.match(hook(s, done, ME), /\[servers-running\].*release --mine/);
  run(s, ['release', '--mine'], { handle: ME });
  assert.ok(await gone(pid));
  assert.equal(hook(s, rm, null), null);
  assert.equal(hook(s, done, ME), null);
});

test('doctor finds a server whose worktree is gone and --fix stops it, leaving a live worktree and a plain folder alone', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const [live, deleted] = [worktreeDir(s, 'live'), worktreeDir(s, 'deleted')];
  const plain = join(s.dir, 'plain');
  mkdirSync(plain);
  const base = await freeBlock(SLICE, 3);
  const liveServer = await serve(live, base);
  const plainServer = await serve(plain, base + 1);
  const deletedServer = await serve(deleted, base + 2);
  rmSync(deleted, { recursive: true });
  const found = JSON.parse(run(s, ['doctor', '--json']).out).environments[0].orphanServers;
  assert.deepEqual(found.orphans.map((o) => o.match(/port=(\d+)/)[1]).sort(), [String(base + 2)]);
  assert.equal(found.stopped, 0);
  assert.ok(alive(deletedServer));
  const fixed = JSON.parse(run(s, ['doctor', '--fix', '--json']).out).environments[0].orphanServers;
  assert.equal(fixed.stopped, 1);
  assert.ok(await gone(deletedServer));
  assert.ok(alive(liveServer) && alive(plainServer));
});

test('the command doctor sends to another environment finds the script by its version-free path and runs a sweep', lsofTest, () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const r = spawnSync('sh', ['-c', remoteSweepCommand(false)], { encoding: 'utf8', env: envOf(s) });
  assert.match(r.stdout, /^sweep done: 0 orphans, 0 stopped/m, r.stderr);
});

test('release spares a listener in the worktree outside ports.watch', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const mine = worktreeDir(s, 'mine');
  const agentSocket = await serve(mine, await freePortOutside());
  assert.deepEqual(JSON.parse(run(s, ['release', mine, '--json']).out).stopped, []);
  assert.ok(alive(agentSocket));
});

test('release spares the process that called it, even several levels up', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const mine = worktreeDir(s, 'mine');
  const port = Number(run(s, ['port', mine]).out);
  const outFile = join(s.dir, 'release.json');
  const agent = `require('http').createServer().listen(${port}, () => { require('fs').writeFileSync(${JSON.stringify(outFile)}, require('child_process').execSync('sh -c "node ${SCRIPT} release ${mine} --json; true"', { env: ${JSON.stringify(envOf(s))} })); })`;
  const r = spawnSync('sh', ['-c', `node -e ${JSON.stringify(agent)} >/dev/null 2>&1 & echo $!`], { cwd: mine, encoding: 'utf8' });
  const pid = Number(r.stdout);
  try {
    for (let i = 0; i < 100 && !existsSync(outFile); i++) await wait(50);
    assert.deepEqual(JSON.parse(readFileSync(outFile, 'utf8')).stopped, []);
    assert.ok(alive(pid));
  } finally {
    process.kill(pid);
  }
});

test('release stops the servers of the worktree it names and not those of a worktree nested inside it', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const outer = worktreeDir(s, 'outer');
  const inner = join(outer, 'nested');
  mkdirSync(inner);
  writeFileSync(join(inner, '.git'), 'gitdir: elsewhere\n');
  const base = await freeBlock(SLICE, 2);
  const outerServer = await serve(outer, base);
  const innerServer = await serve(inner, base + 1);
  assert.deepEqual(JSON.parse(run(s, ['release', outer, '--json']).out).stopped.map((r) => r.port), [base]);
  assert.ok(await gone(outerServer));
  assert.ok(alive(innerServer));
});

test('a worker that shares a worktree it did not create is not refused for, and does not stop, the servers there', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const shared = worktreeDir(s, 'shared');
  const me = workerRow('me', 'task_me', null, `repo::${shared}`, { agentTerminalHandle: ME });
  const sibling = workerRow('sib', 'task_sib', null, `repo::${shared}`);
  const worktrees = [{ id: `repo::${shared}`, path: shared, projectId: 'github:org/repo', parentWorktreeId: null }];
  writeFileSync(s.state, JSON.stringify({ ...JSON.parse(readFileSync(s.state, 'utf8')), workers: [me, sibling], worktrees }));
  const pid = await serve(shared, await freeBlock(SLICE));
  assert.equal(hook(s, 'orca orchestration send --type worker_done --subject x --body y', ME), null);
  assert.match(run(s, ['release', '--mine'], { handle: ME }).out, /Name a worktree path|nothing running/);
  assert.ok(alive(pid));
});

test('release --mine stops the servers of a worker whose worktree has no parent', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const tree = worktreeDir(s, 'top-level');
  const me = workerRow('me', 'task_me', null, `repo::${tree}`, { agentTerminalHandle: ME });
  const worktrees = [{ id: `repo::${tree}`, path: tree, projectId: 'github:org/repo', parentWorktreeId: null, isMainWorktree: false }];
  writeFileSync(s.state, JSON.stringify({ ...JSON.parse(readFileSync(s.state, 'utf8')), workers: [me], worktrees }));
  const pid = await serve(tree, await freeBlock(SLICE));
  assert.equal(JSON.parse(run(s, ['release', '--mine', '--json'], { handle: ME }).out).stopped.length, 1);
  assert.ok(await gone(pid));
});

function linkedWorktree(s) {
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const main = join(s.dir, 'main');
  mkdirSync(main);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'init');
  const linked = join(s.dir, 'linked');
  git(main, 'worktree', 'add', '-q', '-b', 'feat', linked);
  return { main: realpathSync(main), linked: realpathSync(linked) };
}

test('release --mine falls back to the git worktree it runs in when Orca names none, and never to a main checkout', lsofTest, async () => {
  const s = scratch({ table: { ...TABLE, ...PORTS } });
  const { main, linked } = linkedWorktree(s);
  const me = workerRow('me', 'task_me', null, 'repo::/gone', { agentTerminalHandle: ME });
  writeFileSync(s.state, JSON.stringify({ ...JSON.parse(readFileSync(s.state, 'utf8')), workers: [me], worktrees: [] }));
  const base = await freeBlock(SLICE, 2);
  const mainServer = await serve(main, base);
  assert.match(run(s, ['release', '--mine'], { handle: ME, cwd: main }).out, /Name a worktree path/);
  assert.ok(alive(mainServer));
  const pid = await serve(linked, base + 1);
  assert.equal(JSON.parse(run(s, ['release', '--mine', '--json'], { handle: ME, cwd: linked }).out).stopped.length, 1);
  assert.ok(await gone(pid));
  assert.match(run(s, ['release', '--mine'], { cwd: linked }).out, /Name a worktree path/);
});

test('the brief check requires the base branch, pre-PR review and required-skill subagent lines', () => {
  const lines = ['base branch', 'pre-PR review', 'a required skill spawns'];
  const config = { ...TABLE, briefMustInclude: lines };
  const check = (spec) => checkStart({ '--model': 'model-medium', '--effort': 'high', '--environment': 'local', '--worktree': 'new-child' }, { role: 'coordinator', config, via: 'wrapper', spec });
  const missing = check('Branch from the base branch release.').find((p) => p.rule === 'brief');
  assert.ok(missing.message.includes('pre-PR review') && missing.message.includes('a required skill spawns') && !missing.message.includes('base branch,'));
  assert.deepEqual(check(lines.join(' ')).filter((p) => p.rule === 'brief'), []);
});

test('a start on a Fable model is refused unless the table allows that exact ID; other models pass', () => {
  const check = (model, config = TABLE, overrides = {}) =>
    checkStart({ '--model': model, '--effort': 'medium', '--environment': 'local', '--worktree': 'new-child', '--spec': 'x' }, { role: 'coordinator', config, via: 'wrapper', spec: 'x', overrides }).map((p) => p.rule);
  for (const model of ['claude-fable-5-2', 'FABLE', 'x-Fable-y']) assert.deepEqual(check(model, TABLE, { model: 'words' }), ['model-barred']);
  for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']) assert.deepEqual(check(model, TABLE, { model: 'words' }), []);
  const allowed = { ...TABLE, allowModels: ['Claude-Fable-5-2'] };
  assert.deepEqual(check('claude-fable-5-2', allowed, { model: 'words' }), []);
  assert.deepEqual(check('claude-fable-5-3', allowed, { model: 'words' }), ['model-barred']);
  for (const bad of [null, 'claude-fable-5-2']) assert.deepEqual(check('claude-fable-5-2', { ...TABLE, allowModels: bad }, { model: 'words' }), ['model-barred']);
  assert.match(checkStart({ '--model': 'claude-fable-5-2', '--effort': 'medium', '--environment': 'local', '--worktree': 'new-child', '--spec': 'x' }, { role: 'coordinator', config: TABLE, via: 'wrapper', spec: 'x', overrides: { model: 'words' } })[0].message, /allowModels/);
});

test('a review start never runs on Fable, even with an override; build starts and other review models pass', () => {
  const config = { ...TABLE, reviewNever: ['fable'], allowModels: ['claude-fable-5-2'], kinds: { ...TABLE.kinds, review: { model: 'claude-opus-5-5', effort: 'medium' } } };
  const check = (model, extra = {}, spec = 'Do the work.') => checkStart({ '--model': model, '--effort': 'medium', '--environment': 'local', '--worktree': 'new-child', '--spec': 'x', ...extra }, { role: 'coordinator', config, via: 'wrapper', spec, overrides: { model: 'the user said so' } });
  const rules = (problems) => problems.map((p) => p.rule);
  assert.deepEqual(rules(check('claude-fable-5-2')), []);
  const reviewKind = checkStart({ '--model': 'claude-fable-5-2', '--effort': 'medium', '--environment': 'local', '--worktree': 'new-child', '--spec': 'x' }, { role: 'coordinator', config, via: 'wrapper', spec: 'x', kind: 'review', overrides: { model: 'words' } });
  assert.deepEqual(rules(reviewKind), ['review-model']);
  assert.match(reviewKind[0].message, /--model claude-opus-5-5 --effort medium/);
  assert.deepEqual(rules(check('claude-fable-5-2', { '--task-title': 'Interrogate the diff' })), ['review-model']);
  assert.deepEqual(rules(check('claude-fable-5-2', {}, 'Review the diff of PR 12.\nMore.')), ['review-model']);
  assert.deepEqual(rules(check('claude-fable-5-2', { '--task-title': 'Review PR #86' })), ['review-model']);
  assert.deepEqual(rules(check('claude-fable-5-2', {}, '# Task\nReview PR 86')), ['review-model']);
  assert.deepEqual(rules(check('claude-fable-5-2', {}, 'Build the card.\nAdd tests.\nThen review the diff.')), []);
  assert.deepEqual(rules(check('claude-opus-5-5', { '--task-title': 'review-pr 12' })), []);
});

test('a review start is refused while the pstack sheet lists fable in a reviewer or judge pool', () => {
  const sheet = 'strongest judgment: fable\npreview builder: fable\ninterrogate reviewers: opus # not fable\narena runners: opus, fable\narchitect runners: opus, fable\narena cross-judge pool: opus, fable\ninterrogate reviewers: opus, sonnet\n';
  const start = (pstackModels, spec = 'Review the diff.') => checkStart({ '--model': 'model-medium', '--effort': 'high', '--environment': 'local', '--worktree': 'new-child', '--spec': 'x' }, { role: 'coordinator', config: { ...TABLE, reviewNever: ['fable'] }, via: 'wrapper', spec, pstackModels });
  const [problem] = start(sheet);
  assert.equal(problem.rule, 'pstack-pool');
  assert.ok(problem.message.includes('arena cross-judge pool') && !problem.message.includes('runners') && !problem.message.includes('strongest'));
  assert.deepEqual(start(sheet.replace('opus, fable\ninterrogate', 'opus\ninterrogate').replace(/arena cross-judge pool.*\n/, '')), []);
  assert.deepEqual(start(sheet, 'Build the card.'), []);
});

test('with an empty reviewNever a Fable review start and a Fable pool pass', () => {
  const flags = { '--model': 'claude-fable-5-2', '--effort': 'medium', '--environment': 'local', '--worktree': 'new-child', '--spec': 'x' };
  const config = { ...TABLE, allowModels: ['claude-fable-5-2'], kinds: { ...TABLE.kinds, review: { model: 'claude-fable-5-2', effort: 'medium' } } };
  const start = (cfg) => checkStart(flags, { role: 'coordinator', config: cfg, via: 'wrapper', spec: 'Review PR 12.', kind: 'review', pstackModels: 'interrogate reviewers: opus, fable\n' });
  assert.deepEqual(start(config), []);
  assert.deepEqual(start({ ...config, reviewNever: [] }), []);
  assert.deepEqual(start({ ...config, reviewNever: ['fable'] }).map((p) => p.rule), ['review-model', 'pstack-pool']);
});

const WATCH_TABLE = {
  ...TABLE,
  allowModels: ['claude-fable-5-2'],
  kinds: {
    build: { model: 'model-large', effort: 'medium', for: 'new builds' },
    tooling: { model: 'model-medium', effort: 'high', for: 'tooling' },
    barred: { model: 'x-fable-9', effort: 'low', for: 'never offered' },
  },
};

function watcher(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `let t = ''; process.stdin.on('data', (c) => (t += c)); process.stdin.on('end', () => { const event = JSON.parse(t); ${body} });`);
  return { command: [process.execPath, file], timeoutMs: 600 };
}

const watchLines = (s) => (existsSync(join(s.dir, 'start-watch.jsonl')) ? readFileSync(join(s.dir, 'start-watch.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

function startWith(startWatch) {
  const s = scratch({ table: { ...TABLE, startWatch } });
  const r = run(s, ['start', '--here', '--kind', 'build', '--', '--spec', 'Build the card.', '--agent', 'a']);
  const launched = existsSync(`${s.state}.log`) && readFileSync(`${s.state}.log`, 'utf8').includes('orchestration worker-start');
  return { s, r, launched };
}

test('start watch: the choice set is the table models plus allowModels, and a barred model is never offered', () => {
  const choices = watchChoices(WATCH_TABLE);
  assert.deepEqual(Object.keys(choices.models), ['model-large', 'model-medium', 'claude-fable-5-2']);
  assert.equal(choices.models['model-large'], 'new builds');
  assert.deepEqual(Object.keys(choices.efforts), ['medium', 'high', 'low']);
  assert.deepEqual(Object.keys(watchChoices({ ...WATCH_TABLE, allowModels: undefined }).models), ['model-large', 'model-medium']);
});

test('start watch: Jev agreeing and disagreeing both log the record and both still launch', () => {
  const agree = 'console.log(JSON.stringify({ status: "ok", jev: event.table, confidence: { model: 0.9, effort: 0.8 }, agree: { model: true, effort: true, both: true } }));';
  const disagree = 'console.log(JSON.stringify({ status: "ok", jev: { model: "model-small", effort: "low" }, confidence: { model: 0.7, effort: 0.6 }, agree: { model: false, effort: false, both: false } }));';
  for (const [name, body, both] of [['agree', agree, true], ['disagree', disagree, false]]) {
    const s0 = scratch();
    const { s, r, launched } = startWith(watcher(s0.dir, `${name}.mjs`, body));
    assert.equal(r.code, 0, r.err);
    assert.ok(launched, name);
    const [line] = watchLines(s);
    assert.equal(line.status, 'ok');
    assert.equal(line.kind, 'build');
    assert.deepEqual(line.table, { model: 'model-large', effort: 'medium' });
    assert.equal(line.agree.both, both);
    assert.equal(typeof line.confidence.model, 'number');
    assert.match(line.ts, /^\d{4}-\d\d-\d\dT/);
  }
});

test('start watch: the watcher sees the kind, the table pick, the brief and the closed choice set', () => {
  const s0 = scratch();
  const seen = join(s0.dir, 'seen.json');
  const { launched } = startWith(watcher(s0.dir, 'seen.mjs', `process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(event)); console.log('{"status":"ok"}');`));
  assert.ok(launched);
  const event = JSON.parse(readFileSync(seen, 'utf8'));
  assert.equal(event.kind, 'build');
  assert.deepEqual(event.table, { model: 'model-large', effort: 'medium' });
  assert.equal(event.spec, 'Build the card.');
  assert.deepEqual(Object.keys(event.models), ['model-large', 'model-medium', 'model-small']);
});

test('start watch: a crash, a timeout, bad output and a missing command are logged as failed and the worker still launches', () => {
  const s0 = scratch();
  const cases = {
    crash: watcher(s0.dir, 'crash.mjs', 'process.exit(3);'),
    timeout: { ...watcher(s0.dir, 'slow.mjs', 'setTimeout(() => console.log("{}"), 5000);'), timeoutMs: 300 },
    garbage: watcher(s0.dir, 'garbage.mjs', 'console.log("not json");'),
    noStatus: watcher(s0.dir, 'nostatus.mjs', 'console.log("{}");'),
    missing: { command: [join(s0.dir, 'no-such-command')] },
  };
  for (const [name, startWatch] of Object.entries(cases)) {
    const { s, r, launched } = startWith(startWatch);
    assert.equal(r.code, 0, `${name}: ${r.err}`);
    assert.ok(launched, name);
    const [line] = watchLines(s);
    assert.equal(line.status, 'failed', name);
    assert.ok(line.error, name);
  }
});

test('start watch: a table pick outside the choice set is logged as skipped and runs no watcher', () => {
  const s0 = scratch();
  const marker = join(s0.dir, 'ran');
  const startWatch = watcher(s0.dir, 'mark.mjs', `process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); console.log('{"status":"ok"}');`);
  const config = { ...TABLE, startWatch };
  const log = join(s0.dir, 'skip.jsonl');
  const line = runStartWatch(config, { kind: null, model: 'hand-passed-model', effort: 'medium', spec: 'x' }, log);
  assert.equal(line.status, 'skipped');
  assert.equal(existsSync(marker), false);
  assert.equal(runStartWatch(config, { kind: 'build', model: 'model-large', effort: 'medium', spec: 'x' }, log).status, 'ok');
  assert.equal(existsSync(marker), true);
});

test('start watch: it is off without a startWatch entry, on a dry run, and when the pair is missing', () => {
  const s = scratch();
  assert.equal(run(s, ['start', '--here', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']).code, 0);
  assert.equal(watchLines(s).length, 0);
  const watched = scratch({ table: { ...TABLE, startWatch: watcher(s.dir, 'w.mjs', 'console.log("{}");') } });
  assert.equal(run(watched, ['start', '--dry-run', '--here', '--kind', 'build', '--', '--spec', 'x', '--agent', 'a']).code, 0);
  assert.equal(watchLines(watched).length, 0);
  assert.equal(runStartWatch({ startWatch: watcher(s.dir, 'w.mjs', 'console.log("{}");') }, { kind: 'build' }, join(s.dir, 'x.jsonl')), null);
  assert.equal(existsSync(join(s.dir, 'x.jsonl')), false);
});
