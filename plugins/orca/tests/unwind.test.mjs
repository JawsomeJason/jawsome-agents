import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { buildFixture } from './fixture.mjs';

const SCRIPT = fileURLToPath(new URL('../skills/orca-unwind/scripts/unwind.mjs', import.meta.url));

function unwind(fx, ...args) {
  const out = execFileSync('node', [SCRIPT, ...args, '--backup-root', fx.backups, '--notes', fx.notes], { cwd: fx.paths.coordinator, env: fx.env, encoding: 'utf8' });
  return JSON.parse(out);
}
const row = (report, path) => report.worktrees.find((w) => w.path === path);
const calls = (fx) => readFileSync(`${fx.stateFile}.log`, 'utf8');

test('sort puts each recorded case in its bin', () => {
  const fx = buildFixture();
  const r = unwind(fx, 'sort');
  const bin = (p) => row(r, p).bin;
  assert.match(row(r, fx.paths.rebased).reason, /rebased/);
  assert.equal(bin(fx.paths.rebased), 'safe');
  assert.match(row(r, fx.paths.sameTree).reason, /same tree/);
  assert.equal(bin(fx.paths.sameTree), 'safe');
  assert.match(row(r, fx.paths.squashed).reason, /squash-merged/);
  assert.equal(bin(fx.paths.squashed), 'safe');
  assert.equal(bin(fx.paths.trial), 'backup');
  assert.equal(row(r, fx.paths.trial).kind, 'diff');
  assert.equal(bin(fx.paths.unpushed), 'backup');
  assert.equal(row(r, fx.paths.unpushed).kind, 'bundle');
  assert.equal(bin(fx.paths.held), 'leave');
  assert.match(row(r, fx.paths.held).reason, /helper d-helper/);
  assert.match(row(r, fx.paths.helperOwn).reason, /live dispatch d-helper/);
  assert.match(row(r, fx.paths.notInRun).reason, /not created by this run/);
  assert.match(row(r, fx.paths.coordinator).reason, /coordinator/);
  assert.equal(bin(fx.paths.unmanaged), 'safe');
  assert.equal(row(r, fx.paths.unmanaged).managedBy, 'git');
  assert.equal(bin(fx.paths.todoCard), 'safe');
  assert.equal(r.folders.find((f) => f.path === fx.paths.caches).bin, 'safe');
  assert.equal(r.folders.find((f) => f.path === fx.paths.notCaches).bin, 'leave');
  assert.equal(r.applied, false);
});

test('a dry run changes nothing', () => {
  const fx = buildFixture();
  const r = unwind(fx, 'remove');
  assert.equal(r.applied, false);
  for (const p of Object.values(fx.paths)) assert.ok(existsSync(p), p);
  assert.doesNotMatch(calls(fx), /worktree rm|worker-stop|worker-release|send/);
});

test('remove --apply backs up, removes, refuses the helper-held worktree, and reruns clean', () => {
  const fx = buildFixture();
  const r = unwind(fx, 'remove', '--apply');
  assert.deepEqual(r.failed, []);
  for (const k of ['rebased', 'sameTree', 'squashed', 'trial', 'unpushed', 'unmanaged', 'todoCard', 'caches']) assert.ok(!existsSync(fx.paths[k]), `${k} still on disk`);
  for (const k of ['held', 'helperOwn', 'notInRun', 'coordinator', 'notCaches']) assert.ok(existsSync(fx.paths[k]), `${k} was removed`);
  assert.ok(r.leftAlone.some((x) => x.path === fx.paths.held && /helper/.test(x.reason)));
  const backups = Object.fromEntries(r.backedUp.map((b) => [b.path, b.backup]));
  assert.match(readFileSync(backups[fx.paths.trial], 'utf8'), /base migrated[\s\S]*added by the trial/);
  assert.ok(backups[fx.paths.unpushed].endsWith('.bundle') && existsSync(backups[fx.paths.unpushed]));
  assert.doesNotMatch(calls(fx), /--force/);
  assert.doesNotMatch(calls(fx), /worktree rm --worktree id:w-(held|helper-own)/);
  const again = unwind(fx, 'remove', '--apply');
  assert.deepEqual(again.removed, []);
  assert.deepEqual(again.failed, []);
});

test('prove-bundles restores each bundle to the HEAD it saved, dirty work included', () => {
  const fx = buildFixture();
  const r = unwind(fx, 'prove-bundles');
  assert.equal(r.proofs.length, 2);
  for (const p of r.proofs) assert.equal(p.matches, true, JSON.stringify(p));
  assert.ok(existsSync(fx.paths.unpushed));
  assert.equal(execFileSync('git', ['-C', fx.paths.trial, 'status', '--porcelain'], { encoding: 'utf8' }).trim().split('\n').length, 2);
});

test('settle stops the idle worker, releases only settled ones, and never hits dispatch_inactive', () => {
  const fx = buildFixture();
  const dry = unwind(fx, 'settle');
  assert.deepEqual(dry.stopped.map((s) => s.id), ['d-idle']);
  const r = unwind(fx, 'settle', '--apply');
  assert.deepEqual(r.failed, []);
  assert.ok(!r.released.some((x) => x.id === 'd-helper'));
  assert.deepEqual(r.stillUnreleased.map((x) => x.id), ['d-helper']);
  assert.doesNotMatch(calls(fx), /worker-release --dispatch d-helper/);
});

test('mail asks only live primary workers and sends to their dispatch, not a terminal', () => {
  const fx = buildFixture();
  const state = JSON.parse(readFileSync(fx.stateFile, 'utf8'));
  const busy = structuredClone(state.workers.find((w) => w.dispatchId === 'd-helper'));
  Object.assign(busy, { dispatchId: 'd-busy', taskId: 't-busy' });
  busy.projection.parent = null;
  state.workers.push(busy);
  writeFileSync(fx.stateFile, JSON.stringify(state));
  const r = unwind(fx, 'mail', '--apply', '--wait-minutes', '0');
  assert.deepEqual(r.mailed.map((m) => m.id).sort(), ['d-busy', 'd-idle']);
  assert.deepEqual(r.waiting.map((m) => m.id).sort(), ['d-busy', 'd-idle']);
  assert.match(calls(fx), /send --to dispatch:d-busy --type question/);
  assert.doesNotMatch(calls(fx), /d-helper/);
});

test('backups older than 30 days are reported, never deleted', async () => {
  const { oldBackups } = await import(SCRIPT);
  const { mkdirSync, mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'unwind-retention-'));
  for (const d of ['2030-01-01', '2030-02-10', 'notes']) mkdirSync(join(root, d));
  assert.deepEqual(oldBackups(root, Date.parse('2030-02-15')), [join(root, '2030-01-01')]);
  assert.ok(existsSync(join(root, '2030-01-01')));
});

const editState = (fx, fn) => {
  const state = JSON.parse(readFileSync(fx.stateFile, 'utf8'));
  fn(state);
  writeFileSync(fx.stateFile, JSON.stringify(state));
};

test('a live helper on a later page of worker-list still blocks removal', () => {
  const fx = buildFixture();
  editState(fx, (s) => s.workers.push(s.workers.splice(s.workers.findIndex((w) => w.dispatchId === 'd-helper'), 1)[0]));
  const out = execFileSync('node', [SCRIPT, 'sort', '--backup-root', fx.backups], { cwd: fx.paths.coordinator, env: { ...fx.env, FAKE_ORCA_PAGE: '2' }, encoding: 'utf8' });
  assert.match(row(JSON.parse(out), fx.paths.held).reason, /helper d-helper/);
});

test('a --keep path given through a symlink is still kept', () => {
  const fx = buildFixture();
  const link = join(fx.root, 'link-to-unpushed');
  symlinkSync(fx.paths.unpushed, link);
  const r = unwind(fx, 'sort', '--keep', link);
  assert.equal(row(r, fx.paths.unpushed).bin, 'leave');
});

test('an origin/HEAD that points at a deleted branch never makes unpushed work safe', () => {
  const fx = buildFixture();
  execFileSync('git', ['-C', fx.main, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone']);
  const r = unwind(fx, 'sort', '--no-fetch');
  assert.equal(row(r, fx.paths.unpushed).bin, 'backup');
});

test('a refused removal keeps its backup, and a rerun writes a second one beside it', () => {
  const fx = buildFixture();
  editState(fx, (s) => (s.refuseRm = ['w-trial', 'w-unpushed']));
  const first = unwind(fx, 'remove', '--apply');
  assert.equal(first.failed.length, 2);
  const again = unwind(fx, 'remove', '--apply');
  const files = [...first.backedUp, ...again.backedUp].map((b) => b.backup);
  assert.equal(new Set(files).size, files.length);
  const trialDiff = first.backedUp.find((b) => b.path === fx.paths.trial).backup;
  assert.match(readFileSync(trialDiff, 'utf8'), /base migrated/);
});

test('remove --apply stops a server running in a worktree before it removes the worktree', { skip: spawnSync('lsof', ['-v']).error ? 'lsof is not installed' : false }, async () => {
  const fx = buildFixture();
  const table = join(fx.root, 'models.json');
  writeFileSync(table, JSON.stringify({ ports: { range: [47100, 47199], watch: [47000, 47199] } }));
  fx.env.ORCA_MODE_CONFIG = table;
  const started = spawnSync('sh', ['-c', `node -e "require('http').createServer().listen(47190)" >/dev/null 2>&1 & echo $!`], { cwd: fx.paths.rebased, encoding: 'utf8' });
  const pid = Number(started.stdout);
  await new Promise((ok) => setTimeout(ok, 500));
  const r = unwind(fx, 'remove', '--apply');
  assert.deepEqual(r.serversStopped.map((x) => [x.path, x.port, x.pid]), [[fx.paths.rebased, 47190, pid]]);
  assert.ok(!existsSync(fx.paths.rebased));
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((ok) => setTimeout(ok, 50));
  }
  assert.fail('the server outlived its worktree');
});

test('remove --apply leaves a dirty worktree untouched when the servers in it cannot be checked', async () => {
  const fx = buildFixture();
  const bin = mkdtempSync(join(tmpdir(), 'unwind-bin-'));
  for (const tool of ['git', 'node']) symlinkSync(execFileSync('which', [tool], { encoding: 'utf8' }).trim(), join(bin, tool));
  const out = execFileSync(process.execPath, [SCRIPT, 'remove', '--apply', '--backup-root', fx.backups, '--notes', fx.notes], { cwd: fx.paths.coordinator, env: { ...fx.env, PATH: bin }, encoding: 'utf8' });
  const r = JSON.parse(out);
  assert.ok(r.failed.some((f) => f.path === fx.paths.trial && /release/.test(f.error)), JSON.stringify(r.failed));
  assert.notEqual(execFileSync('git', ['-C', fx.paths.trial, 'status', '--porcelain'], { encoding: 'utf8' }), '');
});
