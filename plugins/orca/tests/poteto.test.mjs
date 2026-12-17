import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const SCRIPT = join(new URL('.', import.meta.url).pathname, '../skills/poteto/scripts/run.mjs');

function cli(dir, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, POTETO_RUNS_DIR: dir }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

test('the three plan forms become one run record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poteto-'));
  const plan = join(dir, 'plan.md');
  writeFileSync(plan, '# Plan\n');
  const kinds = ['DSE-374', plan, 'Swap the Badge stroke for a box-shadow'].map((input) => JSON.parse(cli(dir, 'show', cli(dir, 'new', input).out).out).plan.kind);
  assert.deepEqual(kinds, ['jira', 'file', 'chat']);
});

test('a cold reader picks the run up from the record alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poteto-'));
  const id = cli(dir, 'new', 'DSE-374').out;
  cli(dir, 'unit', id, '--branch', 'feat/DSE-374-skins', '--owner', 'worker:build');
  cli(dir, 'set', id, '--stage', 'build', '--owner', 'worker:build', '--evidence', 'branch pushed');
  assert.equal(cli(dir, 'list').out, `${id}\tbuild\tworker:build\t-`);
  assert.equal(JSON.parse(cli(dir, 'show', id).out).units[0].owner, 'worker:build');
});

test('a stage change without an owner is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poteto-'));
  const id = cli(dir, 'new', 'DSE-374').out;
  assert.match(cli(dir, 'set', id, '--stage', 'verify').err, /--owner is required/);
});

test('the hand-over refuses a missing part and counts touches by kind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'poteto-'));
  const id = cli(dir, 'new', 'DSE-374').out;
  assert.match(cli(dir, 'handover', id, '--changed', 'x', '--proof', 'y', '--risk', 'z').err, /missing: unsure/);
  assert.match(cli(dir, 'card', id).err, /no hand-over yet/);
  cli(dir, 'touch', id, '--kind', 'decision', '--text', '1A');
  cli(dir, 'handover', id, '--changed', 'x', '--proof', 'y', '--risk', 'z', '--unsure', 'nothing');
  assert.match(cli(dir, 'card', id).out, /Touches: 1 \(correction 0, nudge 0, approval 0, decision 1\)/);
});
