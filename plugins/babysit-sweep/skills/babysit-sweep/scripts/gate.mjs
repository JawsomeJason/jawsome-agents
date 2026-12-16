#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decide, readJson, readLedger } from './decide.mjs';
import { BudgetLow, defaultConfigPath, readConfig, record, sweep } from './sweep.mjs';
import { triageSnapshot } from './triage.mjs';

export const defaultStateDir = () => join(homedir(), '.config', 'jawsome', 'babysit-sweep');

/** 0 wakes the run: there is work for a script or a model, or the owner's list changed. 1 lets it sleep. */
export function gate(snapshot, { ledger = [], config = {}, previousOwner = [] } = {}) {
  const actions = decide(snapshot.prs, ledger, config);
  const owner = [...new Set(actions.filter((a) => a.lane === 'owner').map((a) => `${a.pr}:${a.kind}`))].sort();
  const work = actions.some((a) => a.lane !== 'owner');
  const changed = owner.join('\n') !== [...previousOwner].sort().join('\n');
  return { code: work || changed ? 0 : 1, actions, owner };
}

function main(argv) {
  const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const config = readConfig(at('--config') ?? process.env.BABYSIT_SWEEP_CONFIG ?? defaultConfigPath());
  const dir = at('--dir') ?? defaultStateDir();
  if (!config.repos?.length) throw new Error('no repos: list "repos" in the config');
  mkdirSync(dir, { recursive: true });
  let snapshot;
  try {
    const previous = readJson(join(dir, 'snapshot.json'), undefined);
    snapshot = triageSnapshot(sweep({ repos: config.repos, author: config.author, drafts: Boolean(config.drafts), config, previous, budgetFloor: config.budgetFloor ?? 1000 }), { config, cacheDir: join(dir, 'logs') });
  } catch (error) {
    // A low budget is not a failure: keep the old files and let the run sleep.
    if (error instanceof BudgetLow) console.error(`budget low: ${error.remaining} points left, resets ${error.resetAt}; kept the old snapshot`);
    else if (/rate limit/i.test(error.message)) console.error('rate limit reached; kept the old snapshot');
    else throw error;
    return 1;
  }
  const { code, actions, owner } = gate(snapshot, { ledger: readLedger(join(dir, 'ledger.jsonl')), config, previousOwner: readJson(join(dir, 'owner.json'), []) });
  // The run that follows reads these instead of sweeping again.
  writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(snapshot, null, 2));
  writeFileSync(join(dir, 'actions.json'), JSON.stringify(actions, null, 2));
  writeFileSync(join(dir, 'owner.json'), JSON.stringify(owner, null, 2));
  if (at('--record')) record(at('--record'), snapshot);
  const lanes = {};
  for (const a of actions) lanes[a.lane] = (lanes[a.lane] ?? 0) + 1;
  console.error(JSON.stringify({ calls: snapshot.calls, points: snapshot.points, remaining: snapshot.remaining, reread: snapshot.reread, verdicts: snapshot.verdicts, lanes, dir }));
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
