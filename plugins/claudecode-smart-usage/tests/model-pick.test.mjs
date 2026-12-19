import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide, pick } from '../scripts/model-pick/model-pick.mjs';
import { hook } from '../hooks/model-pick.mjs';

const tmpLog = () => join(mkdtempSync(join(tmpdir(), 'model-pick-')), 'picks.jsonl');
const rows = (path) => readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const answers = (reasoning, code, review, speaks = 0.1, confidence = 0.9) => ({
  reasoning: { score: reasoning, confidence },
  writes_code: { noul: code },
  reviews_work: { noul: review },
  speaks_for_user: { noul: speaks },
});
const jev = (a) => async () => ({ ok: true, json: async () => ({ model: 'jev-test', answers: a }) });
const down = async () => { throw new Error('network down'); };
const opts = (logPath, fetchImpl) => ({ key: 'k', fetchImpl, logPath });

test('decide maps each kind of job to its pair and never Fable', () => {
  assert.deepEqual(decide(answers(0.3, 0.1, 0.1)), { model: 'claude-haiku-5-5', effort: 'low', rule: 'routine' });
  assert.equal(decide(answers(1.5, 0.2, 0.9)).rule, 'reviewer');
  assert.equal(decide(answers(2.9, 0.4, 0.9)).rule, 'reviewer');
  assert.deepEqual(decide(answers(2.7, 0.9, 0.1)), { model: 'claude-opus-5-5', effort: 'high', rule: 'code-or-hard' });
  assert.equal(decide(answers(1.5, 0.5, 0.1)).rule, 'unsure-default');
  assert.equal(decide(answers(1.5, 0.1, 0.1)).rule, 'judgment');
});

test('pick uses Jev and logs every determination', async () => {
  const logPath = tmpLog();
  const r = await pick({ job: 'fix the bug', caller: '/w', pickedFor: 'fix', fallback: { model: 'x', effort: 'y' }, ...opts(logPath, jev(answers(2.7, 0.9, 0.1))) });
  assert.deepEqual(r, { model: 'claude-opus-5-5', effort: 'high', sources: { model: 'picked', effort: 'picked' }, rule: 'code-or-hard' });
  const [row] = rows(logPath);
  assert.equal(row.caller, '/w');
  assert.equal(row.for, 'fix');
  assert.equal(row.jevModel, 'jev-test');
  assert.match(row.payloadSha, /^[0-9a-f]{12}$/);
  assert.ok(row.rules && row.answers && row.pick);
});

test('pick falls back and logs the error when Jev fails', async () => {
  const logPath = tmpLog();
  const r = await pick({ job: 'j', caller: '/w', fallback: { model: 'claude-sonnet-5-5', effort: 'medium' }, ...opts(logPath, down) });
  assert.deepEqual(r.sources, { model: 'fallback', effort: 'fallback' });
  assert.equal(r.model, 'claude-sonnet-5-5');
  assert.match(rows(logPath)[0].error, /network down/);
});

test('given values win, and a full pair skips Jev', async () => {
  const logPath = tmpLog();
  let calls = 0;
  const r = await pick({ job: 'j', given: { model: 'opus', effort: 'low' }, ...opts(logPath, async () => (calls++, jev({})())) });
  assert.equal(calls, 0);
  assert.deepEqual(r.sources, { model: 'given', effort: 'given' });
});

const event = (input) => ({ cwd: '/s', tool_name: 'Agent', tool_input: { description: 'Find callers', prompt: 'List callers', ...input } });

test('hook fills both from the pick as aliases', async () => {
  const out = await hook(event({}), opts(tmpLog(), jev(answers(0.3, 0.1, 0.1))));
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.deepEqual(out.hookSpecificOutput.updatedInput, { description: 'Find callers', prompt: 'List callers', model: 'haiku', effort: 'low' });
});

test('hook keeps a named model and fills only the effort', async () => {
  const logPath = tmpLog();
  const out = await hook(event({ model: 'opus' }), opts(logPath, jev(answers(1.5, 0.1, 0.1))));
  assert.equal(out.hookSpecificOutput.updatedInput.model, 'opus');
  assert.equal(out.hookSpecificOutput.updatedInput.effort, 'medium');
  assert.deepEqual(rows(logPath)[0].result.sources, { model: 'given', effort: 'picked' });
});

test('hook fills sonnet and medium when Jev fails', async () => {
  const out = await hook(event({ effort: 'high' }), opts(tmpLog(), down));
  assert.equal(out.hookSpecificOutput.updatedInput.model, 'sonnet');
  assert.equal(out.hookSpecificOutput.updatedInput.effort, 'high');
});

test('hook leaves a fork alone', async () => {
  assert.equal(await hook(event({ subagent_type: 'fork' }), opts(tmpLog(), down)), null);
});

test('hook script never blocks: bad input exits 0 with no output', () => {
  const script = fileURLToPath(new URL('../hooks/model-pick.mjs', import.meta.url));
  const r = spawnSync('node', [script], { input: 'not json', encoding: 'utf8', env: { ...process.env, MODEL_PICKS_LOG: tmpLog() } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});
