#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { log, pick } from '../scripts/model-pick/model-pick.mjs';

const ALIAS = { 'claude-haiku-5-5': 'haiku', 'claude-sonnet-5-5': 'sonnet', 'claude-opus-5-5': 'opus' };
export const FALLBACK = { model: 'claude-sonnet-5-5', effort: 'medium' };
export const BUDGET_MS = 2500;

export async function hook(event, opts = {}) {
  const input = event.tool_input ?? {};
  // A fork always runs on its parent's model and effort.
  if (input.subagent_type === 'fork') return null;
  const result = await pick({
    job: [input.description, input.prompt].filter(Boolean).join('\n\n'),
    caller: event.cwd ?? process.cwd(),
    pickedFor: input.description ?? null,
    given: { model: input.model, effort: input.effort },
    fallback: FALLBACK,
    timeoutMs: BUDGET_MS,
    ...opts,
  });
  const updatedInput = { ...input, model: ALIAS[result.model] ?? result.model, effort: result.effort };
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const out = await hook(JSON.parse(readFileSync(0, 'utf8')));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch (e) {
    log({ at: new Date().toISOString(), caller: process.cwd(), error: `hook: ${String(e?.message ?? e).slice(0, 200)}` });
  }
  process.exit(0);
}
