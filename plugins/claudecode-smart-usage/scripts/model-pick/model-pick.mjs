#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveKey } from '../jev-watch/jev-watch.mjs';

export const RULES_VERSION = '2026-12-19.4';
export const JEV_MODEL = 'jev-latest';
export const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const LOG_PATH = process.env.MODEL_PICKS_LOG || join(homedir(), '.claude', 'model-picks.jsonl');
const JOB_LIMIT = 6000;

export const QUESTIONS = {
  reasoning: {
    type: 'score',
    instructions: 'How much reasoning does the work described in `job` take?',
    criteria: [
      'A fixed routine: relay, tally, list, look up or file things by clear rules',
      'Clear rules plus some judgment about wording or priority',
      'Careful judgment that weighs many sources, people or steps',
      'Hard open-ended problems: designing, debugging or deciding tradeoffs with no clear rule',
    ],
  },
  writes_code: {
    type: 'noul',
    instructions: 'Does the work described in `job` include writing or editing source code itself, rather than handing code work to someone else?',
  },
  reviews_work: {
    type: 'noul',
    instructions: 'Is reviewing work that other people or agents wrote the main point of the work described in `job`?',
  },
  speaks_for_user: {
    type: 'noul',
    instructions: 'Does the work described in `job` post or send messages that other people read, in the name of the person it works for?',
  },
};

const NO = 0.35;
const YES = 0.65;
const LEANS_NO = 0.5;
const HARD = 2.5;

export function decide(a) {
  const p = (k) => a[k]?.noul ?? a[k]?.score;
  const r = a.reasoning?.score;
  const unsure = ['writes_code', 'reviews_work'].filter((k) => p(k) == null || (p(k) > NO && p(k) < YES));
  if (r == null || (a.reasoning?.confidence ?? 1) < 0.4) unsure.push('reasoning');
  const mayActForUser = (p('speaks_for_user') ?? 1) >= NO;
  const routine = r != null && r < 0.8 && (a.reasoning?.confidence ?? 0) >= 0.8 && !mayActForUser;
  if (routine && p('writes_code') < LEANS_NO && p('reviews_work') < LEANS_NO) return { model: 'claude-haiku-5-5', effort: 'low', rule: 'routine' };
  if (p('reviews_work') >= YES) return { model: 'claude-opus-5-5', effort: 'medium', rule: 'reviewer' };
  if (unsure.length) return { model: 'claude-sonnet-5-5', effort: 'medium', rule: 'unsure-default', unsure };
  if (p('writes_code') >= YES || r >= HARD) return { model: 'claude-opus-5-5', effort: r >= HARD ? 'high' : 'medium', rule: 'code-or-hard' };
  return { model: 'claude-sonnet-5-5', effort: 'medium', rule: 'judgment' };
}

export const payloadFor = (job) => ({ model: JEV_MODEL, state: { job: String(job).slice(0, JOB_LIMIT) }, questions: QUESTIONS });
export const payloadHash = (payload) => createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);

export async function askJev(payload, { key = resolveKey(), timeoutMs = 2500, fetchImpl = fetch } = {}) {
  if (!key) throw new Error('no TypeSafe key');
  const res = await fetchImpl(ENDPOINT, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`TypeSafe ${res.status}: ${JSON.stringify(body).slice(0, 200).split(key).join('***')}`);
  return { answers: body.answers ?? body, jevModel: body.model ?? null };
}

export function log(row, path = LOG_PATH) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(row)}\n`);
  } catch {}
}

export async function pick({ job, caller, pickedFor, given = {}, fallback, key, timeoutMs, fetchImpl, logPath }) {
  const started = Date.now();
  const payload = payloadFor(job);
  const row = { at: new Date().toISOString(), caller, for: pickedFor, payloadSha: payloadHash(payload), rules: RULES_VERSION };
  let decided = null;
  if (!given.model || !given.effort) {
    try {
      const { answers, jevModel } = await askJev(payload, { key, timeoutMs, fetchImpl });
      Object.assign(row, { jevModel, answers });
      decided = decide(answers);
    } catch (e) {
      row.error = String(e?.message ?? e).slice(0, 200);
    }
  }
  const source = (k) => (given[k] ? 'given' : decided ? 'picked' : 'fallback');
  const value = (k) => given[k] ?? decided?.[k] ?? fallback?.[k];
  const result = { model: value('model'), effort: value('effort'), sources: { model: source('model'), effort: source('effort') }, rule: decided?.rule ?? null };
  Object.assign(row, { pick: decided, result, ms: Date.now() - started });
  log(row, logPath);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const result = await pick({ ...input, pickedFor: input.for, timeoutMs: input.timeoutMs ?? 5000 });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
