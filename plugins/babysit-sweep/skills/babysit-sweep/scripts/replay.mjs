#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decide, readLedger } from './decide.mjs';
import { defaultConfigPath, readConfig } from './sweep.mjs';

/** What decide returns for each recorded snapshot, oldest first, so a change to decide is checked against real days. */
export function replay(snapshots, { ledger = [], config = {} } = {}) {
  return snapshots.map(({ name, snapshot }) => ({ snapshot: name, actions: decide(snapshot.prs, ledger, config).map(({ pr, lane, kind, why }) => ({ pr, lane, kind, why })) }));
}

function main(argv) {
  const dir = argv[0];
  if (!dir || dir.startsWith('--')) throw new Error('usage: replay.mjs <dir> [--ledger <ledger.jsonl>] [--config <config.json>]');
  const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const names = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  const snapshots = names.map((name) => ({ name, snapshot: JSON.parse(readFileSync(join(dir, name), 'utf8')) }));
  const config = readConfig(at('--config') ?? process.env.BABYSIT_SWEEP_CONFIG ?? defaultConfigPath());
  console.log(JSON.stringify(replay(snapshots, { ledger: readLedger(at('--ledger')), config }), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
