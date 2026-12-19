import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { barredModelProblem } from './rules.mjs';

export const WATCH_LOG = process.env.ORCA_MODE_WATCH_LOG || join(homedir(), '.config', 'orca-mode', 'start-watch.jsonl');

const DEFAULT_TIMEOUT_MS = 6000;
const SPEC_LIMIT = 6000;

export function watchChoices(config) {
  const models = {};
  const efforts = {};
  for (const k of Object.values(config.kinds ?? {})) {
    (models[k.model] ??= []).push(k.for);
    (efforts[k.effort] ??= []).push(k.for);
  }
  for (const m of Array.isArray(config.allowModels) ? config.allowModels : []) models[m] ??= [];
  const describe = (map, keep = () => true) =>
    Object.fromEntries(Object.entries(map).filter(([key]) => keep(key)).map(([key, why]) => [key, [...new Set(why.filter(Boolean))].join('; ')]));
  return { models: describe(models, (m) => !barredModelProblem(m, config)), efforts: describe(efforts) };
}

function lastJsonLine(text) {
  const line = String(text ?? '').trim().split('\n').pop();
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function failure(r) {
  if (r.error?.code === 'ETIMEDOUT') return 'timeout';
  const text = r.error?.message ?? String(r.stderr ?? '').trim().split('\n')[0] ?? '';
  return (text || `exit ${r.status}`).slice(0, 200);
}

export function runStartWatch(config, { kind, model, effort, spec }, logPath = WATCH_LOG) {
  const watch = config.startWatch;
  if (!Array.isArray(watch?.command) || !watch.command.length || !model || !effort) return null;
  const started = Date.now();
  let record;
  try {
    const choices = watchChoices(config);
    const event = { kind: kind ?? null, table: { model, effort }, spec: (spec ?? '').slice(0, SPEC_LIMIT), ...choices };
    if (!(model in choices.models) || !(effort in choices.efforts)) {
      record = { status: 'skipped', error: 'the table pick is not in the choice set' };
    } else {
      const r = spawnSync(watch.command[0], watch.command.slice(1), {
        input: JSON.stringify(event),
        encoding: 'utf8',
        timeout: Number.isInteger(watch.timeoutMs) && watch.timeoutMs > 0 ? watch.timeoutMs : DEFAULT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      });
      const out = lastJsonLine(r.stdout);
      record = r.error || r.status !== 0 || typeof out?.status !== 'string' ? { status: 'failed', error: failure(r) } : out;
    }
  } catch (e) {
    record = { status: 'failed', error: String(e.message).slice(0, 200) };
  }
  const line = { ...record, ts: new Date().toISOString(), kind: kind ?? null, table: { model, effort }, ms: Date.now() - started };
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(line)}\n`);
  } catch {}
  return line;
}

export function runStartPick(config, { title, spec, given, fallback }, logPath = WATCH_LOG) {
  const cmd = config.startPick?.command;
  if (!Array.isArray(cmd) || !cmd.length || !spec || (given.model && given.effort)) return null;
  const input = { job: spec.slice(0, SPEC_LIMIT), caller: process.cwd(), for: title, given, fallback: fallback && { model: fallback.model, effort: fallback.effort } };
  const r = spawnSync(cmd[0], cmd.slice(1), {
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: Number.isInteger(config.startPick.timeoutMs) && config.startPick.timeoutMs > 0 ? config.startPick.timeoutMs : DEFAULT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  const out = lastJsonLine(r.stdout);
  if (!r.error && r.status === 0 && typeof out?.model === 'string' && typeof out?.effort === 'string') return out;
  const line = { status: 'pick-failed', error: failure(r), ts: new Date().toISOString(), for: title, fallback: input.fallback ?? null };
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(line)}\n`);
  } catch {}
  return null;
}
