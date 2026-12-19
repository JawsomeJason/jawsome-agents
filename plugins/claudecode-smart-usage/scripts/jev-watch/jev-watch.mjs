#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const JEV_MODEL = 'jev-1.16.0';
export const BUDGET_MS = 5000;
export const SDK_DIR = process.env.JEV_WATCH_SDK_DIR || join(homedir(), '.config', 'orca-mode', 'jev-watch');

const KEYCHAIN = ['find-generic-password', '-s', 'TypeSafe API', '-a', 'TYPESAFE_API_KEY', '-w'];

export function resolveKey(env = process.env, platform = process.platform, run = execFileSync) {
  if (env.TYPESAFE_API_KEY) return env.TYPESAFE_API_KEY;
  if (platform !== 'darwin') return '';
  try {
    return String(run('security', KEYCHAIN, { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })).trim();
  } catch {
    return '';
  }
}

const options = (map) => Object.fromEntries(Object.entries(map).map(([name, why]) => [name, why || null]));

export async function evaluate(event, { sdk, apiKey, budgetMs = BUDGET_MS }) {
  const { choice, TypeSafeClient } = sdk;
  const client = new TypeSafeClient({ apiKey, defaultModel: JEV_MODEL, timeout: budgetMs, retry: { maxRetries: 0 }, logLevel: 'off' });
  const { answers, model } = await client.systemOne(
    {
      state: { ...(event.kind && { kind: event.kind }), brief: event.spec },
      questions: {
        model: choice('Which model should run the worker task described in `brief`?', options(event.models)),
        effort: choice('How much reasoning effort should the worker task described in `brief` get?', options(event.efforts)),
      },
    },
    { signal: AbortSignal.timeout(budgetMs), timeout: budgetMs },
  );
  const jev = { model: answers.model.choice, effort: answers.effort.choice };
  const agree = { model: jev.model === event.table.model, effort: jev.effort === event.table.effort };
  return {
    status: 'ok',
    jev,
    confidence: { model: answers.model.confidence, effort: answers.effort.confidence },
    agree: { ...agree, both: agree.model && agree.effort },
    jevModel: model,
  };
}

export const loadSdkFrom = (dir) => import(pathToFileURL(join(dir, 'node_modules', '@typesafe-ai', 'sdk', 'dist', 'index.mjs')).href);

export async function main(event, { loadSdk = () => loadSdkFrom(SDK_DIR), key = resolveKey, budgetMs = BUDGET_MS } = {}) {
  const apiKey = key();
  if (!apiKey) return { status: 'no-key' };
  let sdk;
  try {
    sdk = await loadSdk();
  } catch {
    return { status: 'sdk-missing' };
  }
  try {
    return await evaluate(event, { sdk, apiKey, budgetMs });
  } catch (e) {
    const timedOut = e?.name === 'APITimeoutError' || e?.name === 'TimeoutError' || e?.name === 'AbortError';
    return { status: timedOut ? 'timeout' : 'error', error: `${e?.name ?? 'Error'}: ${String(e?.message ?? e).split(apiKey).join('***')}`.slice(0, 200) };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const result = await main(JSON.parse(readFileSync(0, 'utf8')));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
