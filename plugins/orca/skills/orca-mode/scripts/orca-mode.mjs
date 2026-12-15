#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkDone, checkStart, findCalls, kindFor, loadConfig, readSpec } from './rules.mjs';

const ORCA = process.env.ORCA_MODE_ORCA || process.env.ORCA_CLI_COMMAND || 'orca';
const USAGE = `Usage: orca-mode.mjs <verb> [options]
  role                     Print this session's role: coordinator, sub-orchestrator or worker.
  check -- <args>          Check worker-start arguments against the rules without starting anything.
  start [opts] -- <args>   Start a worker the way the rules require. Options:
                             --kind <kind>                    take --model and --effort from the model table
                             --here                           keep it on this environment (an explicit placement)
                             --override-headroom "<words>"    start although headroom says no; quote the user
                             --override-model "<words>"       allow a pair outside the table; quote the user
                             --dry-run                        print the placement and the command, start nothing
  hook                     Read a pre-tool-use event on stdin; deny a worker-start or worker_done that breaks a rule.
  nest [--run <id>] [--root <worktree id>] [--apply]
                           List workers not nested under their parent; --apply sets the parent through Orca.
  doctor                   Per environment: headroom, repo set up, and each configured probe, run in an Orca terminal there.
Every verb prints JSON with --json.`;

function orca(args, { allowFail = false } = {}) {
  const r = spawnSync(ORCA, [...args, '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let doc;
  try {
    doc = JSON.parse(r.stdout);
  } catch {
    doc = { ok: false, error: { code: 'unparsable', message: (r.stderr || r.stdout || '').trim().slice(0, 400) } };
  }
  if (!doc.ok && !allowFail) throw new Error(`${ORCA} ${args.join(' ')}: ${doc.error?.code} ${doc.error?.message}`);
  return doc;
}

function workerRows(extra = []) {
  const rows = [];
  let cursor = null;
  do {
    const doc = orca(['orchestration', 'worker-list', '--environment', 'local', '--full', '--limit', '100', ...extra, ...(cursor ? ['--cursor', cursor] : [])]);
    for (const w of doc.result.workers) {
      rows.push({
        dispatchId: w.dispatchId,
        taskId: w.taskId,
        parentTaskId: w.projection?.parent?.taskId ?? null,
        runId: w.runId,
        terminal: w.agentTerminalHandle,
        worktreeId: w.resource?.worktreeId ?? w.projection?.workspace?.id,
        state: w.workerState,
        terminalState: w.terminalState,
      });
    }
    cursor = doc.result.page?.nextCursor ?? null;
  } while (cursor);
  return rows;
}

export function detectRole() {
  const handle = process.env.ORCA_TERMINAL_HANDLE;
  if (!handle) return { role: 'coordinator', me: null, helpers: [] };
  let all;
  try {
    all = workerRows();
  } catch (e) {
    return { role: 'unknown', me: null, helpers: [], error: e.message };
  }
  const me = all.find((r) => r.terminal === handle);
  if (!me) return { role: 'coordinator', me: null, helpers: [] };
  const helpers = all.filter((r) => r.parentTaskId === me.taskId);
  return { role: helpers.length ? 'sub-orchestrator' : 'worker', me, helpers };
}

function splitArgs(argv) {
  const at = argv.indexOf('--');
  return at < 0 ? [argv, []] : [argv.slice(0, at), argv.slice(at + 1)];
}

function optionsOf(args) {
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) continue;
    if (i + 1 < args.length && !args[i + 1].startsWith('--')) opts[args[i]] = args[++i];
    else opts[args[i]] = true;
  }
  return opts;
}

function flagsToArgs(flags) {
  return Object.entries(flags).flatMap(([k, v]) => (v === true ? [k] : [k, v]));
}

function shell(command) {
  const r = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function envRun(env, path, command, timeoutMs = 60000) {
  const created = orca(['terminal', 'create', '--environment', env, '--worktree', `path:${path}`, '--title', 'orca-mode probe', '--command', `${command}; echo __ORCA_MODE_EXIT=$?; echo __ORCA_MODE_DONE`]);
  const handle = created.result.terminal.handle;
  let text = '';
  for (const end = Date.now() + timeoutMs; Date.now() < end; sleep(1000)) {
    text = (orca(['terminal', 'read', '--environment', env, '--terminal', handle], { allowFail: true }).result?.terminal?.tail ?? []).join('\n');
    if (/^__ORCA_MODE_DONE/m.test(text)) break;
  }
  orca(['terminal', 'close', '--environment', env, '--terminal', handle], { allowFail: true });
  const exit = text.match(/^__ORCA_MODE_EXIT=(\d+)/m);
  return { code: exit ? Number(exit[1]) : null, out: text.split(/^__ORCA_MODE_EXIT/m)[0].trim() };
}

function environments() {
  const hosts = orca(['host', 'list'], { allowFail: true }).result?.hosts ?? [];
  return hosts.filter((h) => h.kind === 'environment').map((h) => ({ name: h.name, id: h.id }));
}

function projectId() {
  return orca(['worktree', 'current', '--environment', 'local'], { allowFail: true }).result?.worktree?.projectId ?? null;
}

export function sameProject(a, b) {
  const tail = (id) => id.slice('github:'.length).split('/').slice(-2).join('/');
  return a === b || (!!a && !!b && a.startsWith('github:') && b.startsWith('github:') && tail(a) === tail(b));
}

function setupOn(env, project) {
  const doc = orca(['project', 'setups', '--environment', env.id], { allowFail: true });
  if (!doc.ok) return { error: doc.error?.code ?? 'unreachable' };
  const row = (doc.result.setups ?? []).find((s) => sameProject(s.projectId, project) && s.setupState === 'ready' && s.repoId && s.kind !== 'folder' && s.hostId === 'local');
  return row ? { row } : { error: 'repo missing' };
}

function headroomReading(config, env, setup) {
  const custom = config.headroom?.environments?.[env.name] ?? config.headroom?.environments?.[env.id];
  if (env.id === 'local') return shell(config.headroom?.command ?? 'headroom');
  if (custom) return shell(custom);
  return envRun(env.id, setup.row.path, config.headroom?.command ?? 'headroom');
}

const passes = (r) => r.code === 0 && /\bok\s*$/.test(r.out);

function twoReadings(config, env, setup) {
  const first = headroomReading(config, env, setup);
  if (!passes(first)) return { ok: false, readings: [first.out] };
  sleep((config.headroom?.intervalSeconds ?? 60) * 1000);
  const second = headroomReading(config, env, setup);
  return { ok: passes(second), readings: [first.out, second.out] };
}

export function place(flags, opts, config) {
  const remote = flags['--on'] ?? (flags['--environment'] !== 'local' ? flags['--environment'] : null);
  const named = remote ?? (opts['--here'] ? 'local' : null);
  const explicit = typeof named === 'string' ? { id: named, name: named } : null;
  const candidates = explicit ? [explicit] : [...environments(), { id: 'local', name: 'local' }];
  const project = projectId();
  const tried = [];
  for (const env of candidates) {
    let setup = null;
    if (env.id !== 'local') {
      setup = setupOn(env, project);
      if (setup.error) {
        tried.push({ environment: env.name, skipped: setup.error });
        continue;
      }
    }
    const h = twoReadings(config, env, setup);
    tried.push({ environment: env.name, headroom: h.readings, ok: h.ok });
    if (h.ok) return { env, setup, tried };
  }
  if (explicit && typeof opts['--override-headroom'] === 'string') {
    const env = explicit;
    const setup = env.id === 'local' ? null : setupOn(env, project);
    return { env, setup: setup?.row ? setup : null, tried, override: opts['--override-headroom'] };
  }
  return { env: null, tried };
}

function applyPlacement(flags, placement) {
  const out = { ...flags };
  delete out['--environment'];
  delete out['--on'];
  if (placement.env.id === 'local') out['--environment'] = 'local';
  else {
    out['--on'] = placement.env.name;
    if (!out['--worktree'] || out['--worktree'] === 'current') out['--worktree'] = 'new-child';
    if (!out['--repo'] && placement.setup?.row) out['--repo'] = `id:${placement.setup.row.repoId}`;
  }
  if (!out['--worktree']) out['--worktree'] = 'new-child';
  return out;
}

function report(doc, asJson, text) {
  process.stdout.write(asJson ? `${JSON.stringify(doc, null, 2)}\n` : `${text}\n`);
}

function cmdStart(argv, asJson) {
  const [mine, rest] = splitArgs(argv);
  const opts = optionsOf(mine);
  const config = loadConfig();
  let flags = optionsOf(rest);
  if (opts['--kind']) {
    const k = config.kinds[opts['--kind']];
    if (!k) return fail(`Unknown --kind ${opts['--kind']}. Kinds: ${Object.keys(config.kinds).join(', ')}.`, asJson);
    flags['--model'] ??= k.model;
    flags['--effort'] ??= k.effort;
  }
  const { role } = detectRole();
  const overrides = { model: opts['--override-model'] };
  let placement = null;
  if (role === 'coordinator' && !flags['--terminal'] && !flags['--retry-of']) {
    placement = place(flags, opts, config);
    if (!placement.env) return fail(`No environment has headroom for a new primary worker. Readings: ${JSON.stringify(placement.tried)}. Say so instead of starting it, or pass --here --override-headroom "<the user's words>".`, asJson, { tried: placement.tried });
    flags = applyPlacement(flags, placement);
  } else if (role !== 'coordinator') {
    flags['--environment'] ??= 'local';
    flags['--worktree'] ??= 'new-child';
  }
  const problems = checkStart(flags, { role, config, via: 'wrapper', spec: readSpec(flags), overrides });
  if (problems.length) return fail(problems.map((p) => `[${p.rule}] ${p.message}`).join('\n'), asJson, { problems });
  const args = ['orchestration', 'worker-start', ...flagsToArgs(flags)];
  const record = { role, kind: kindFor(config, flags['--model'], flags['--effort']), placement: placement && { environment: placement.env.name, tried: placement.tried, override: placement.override ?? null }, overrides, command: [ORCA, ...args] };
  if (opts['--dry-run']) return report(record, asJson, `dry run: ${JSON.stringify(record)}`);
  process.stderr.write(`orca-mode start: ${JSON.stringify(record)}\n`);
  const r = spawnSync(ORCA, args, { stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
}

function fail(message, asJson, extra = {}) {
  process.exitCode = 2;
  report({ ok: false, message, ...extra }, asJson, message);
}

function cmdCheck(argv, asJson) {
  const [mine, rest] = splitArgs(argv);
  const opts = optionsOf(mine);
  const flags = optionsOf(rest);
  const role = opts['--role'] ?? detectRole().role;
  const problems = checkStart(flags, { role, config: loadConfig(), via: opts['--via'] ?? 'hook', spec: readSpec(flags) });
  if (problems.length) process.exitCode = 2;
  report({ role, problems }, asJson, problems.length ? problems.map((p) => `[${p.rule}] ${p.message}`).join('\n') : 'ok');
}

function cmdHook() {
  let event;
  try {
    event = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  const command = event.tool_input?.command;
  if (typeof command !== 'string') return;
  const calls = findCalls(command).filter((c) => c.verb === 'worker-start' || c.flags['--type'] === 'worker_done');
  if (!calls.length) return;
  const config = loadConfig();
  const who = detectRole();
  const problems = [];
  for (const call of calls) {
    if (call.verb === 'worker-start') problems.push(...checkStart(call.flags, { role: who.role, config, via: 'hook', spec: readSpec(call.flags, event.cwd), dynamic: call.dynamic }));
    else problems.push(...checkDone(who.helpers));
  }
  if (!problems.length) return;
  const reason = `Blocked by orca-mode (${who.role}):\n${problems.map((p) => `- [${p.rule}] ${p.message}`).join('\n')}`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}

export function nestPlan(rows, worktrees, root) {
  const byTask = new Map(rows.map((r) => [r.taskId, r]));
  const wt = new Map(worktrees.map((w) => [w.id, w]));
  return rows.map((r) => {
    const parent = r.parentTaskId ? byTask.get(r.parentTaskId) : null;
    const expected = r.parentTaskId ? parent?.worktreeId : root;
    const actual = wt.get(r.worktreeId)?.parentWorktreeId ?? null;
    const base = { dispatchId: r.dispatchId, worktree: r.worktreeId, expectedParent: expected ?? null, actualParent: actual };
    if (!expected) return { ...base, status: r.parentTaskId ? 'parent-not-here' : 'primary-checked-by-coordinator' };
    if (expected === r.worktreeId) return { ...base, status: 'shares-parent-worktree' };
    if (!wt.has(r.worktreeId)) return { ...base, status: 'worktree-gone' };
    return { ...base, status: actual === expected ? 'nested' : 'not-nested' };
  });
}

function cmdNest(argv, asJson) {
  const opts = optionsOf(argv);
  const who = detectRole();
  const run = opts['--run'] ?? who.me?.runId ?? orca(['orchestration', 'run-current', '--environment', 'local'], { allowFail: true }).result?.run?.id;
  if (!run) return fail('No run found. Pass --run <run id>.', asJson);
  const root = opts['--root'] ?? (who.role === 'coordinator' ? orca(['worktree', 'current', '--environment', 'local']).result.worktree.id : null);
  const read = () => [workerRows(['--run', run]), orca(['worktree', 'list', '--environment', 'local']).result.worktrees];
  let [rows, worktrees] = read();
  let plan = nestPlan(rows, worktrees, root);
  const broken = plan.filter((p) => p.status === 'not-nested');
  const fixes = broken.map((p) => ['worktree', 'set', '--environment', 'local', '--worktree', `id:${p.worktree}`, '--parent-worktree', `id:${p.expectedParent}`]);
  if (opts['--apply'] && fixes.length) {
    for (const f of fixes) orca(f, { allowFail: true });
    [rows, worktrees] = read();
    plan = nestPlan(rows, worktrees, root);
  }
  const counts = {};
  for (const p of plan) counts[p.status] = (counts[p.status] ?? 0) + 1;
  const stillBroken = plan.filter((p) => p.status === 'not-nested');
  if (stillBroken.length) process.exitCode = 1;
  const short = (id) => (id ?? '-').split('/').pop();
  const lines = plan.map((p) => `${p.status.padEnd(30)} ${p.dispatchId} ${short(p.worktree)} parent=${short(p.actualParent)} want=${short(p.expectedParent)}`);
  if (!opts['--apply'] && fixes.length) lines.push('', 'Fix with --apply, which runs:', ...fixes.map((f) => `  ${ORCA} ${f.join(' ')}`));
  report({ run, applied: Boolean(opts['--apply']), counts, plan, fixes: opts['--apply'] ? [] : fixes }, asJson, lines.join('\n'));
}

function cmdDoctor(asJson) {
  const config = loadConfig();
  const project = projectId();
  const out = [];
  for (const env of [{ id: 'local', name: 'local' }, ...environments()]) {
    const entry = { environment: env.name };
    let setup = null;
    if (env.id !== 'local') {
      setup = setupOn(env, project);
      entry.repo = setup.error ?? 'ready';
    } else entry.repo = project ? 'ready' : 'no project';
    if (env.id === 'local' || !setup.error) {
      const h = headroomReading(config, env, setup);
      entry.headroom = passes(h) ? 'ok' : h.out.split('\n').pop();
      entry.probes = {};
      for (const [name, command] of Object.entries(config.probes ?? {})) entry.probes[name] = (env.id === 'local' ? shell(command) : envRun(env.id, setup.row.path, command)).code === 0 ? 'pass' : 'fail';
    }
    out.push(entry);
  }
  report({ environments: out }, asJson, out.map((e) => JSON.stringify(e)).join('\n'));
}

function main(argv) {
  const asJson = argv.includes('--json');
  const dd = argv.indexOf('--');
  const args = argv.filter((a, i) => a !== '--json' || (dd >= 0 && i > dd));
  const [verb, ...rest] = args;
  if (verb === 'role') {
    const who = detectRole();
    return report({ role: who.role, dispatchId: who.me?.dispatchId ?? null, runId: who.me?.runId ?? null, helpers: who.helpers.map((h) => h.dispatchId) }, asJson, who.role);
  }
  if (verb === 'check') return cmdCheck(rest, asJson);
  if (verb === 'start') return cmdStart(rest, asJson);
  if (verb === 'hook') return cmdHook();
  if (verb === 'nest') return cmdNest(rest, asJson);
  if (verb === 'doctor') return cmdDoctor(asJson);
  process.stdout.write(`${USAGE}\n`);
  if (verb && verb !== '--help') process.exitCode = 2;
}

if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    if (process.argv[2] === 'hook') process.exit(0);
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
