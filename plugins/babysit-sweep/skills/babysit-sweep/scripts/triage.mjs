#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const ERROR_LINE = /##\[error\]|(^|\s)error(\s|:)|Error:|FAIL\b|exit code [1-9]/;

export function readJobLog(url) {
  const m = /github\.com\/([^/]+\/[^/]+)\/actions\/runs\/\d+\/job\/(\d+)/.exec(url);
  if (!m) throw new Error(`cannot read a job from ${url}`);
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' };
  return execFileSync('gh', ['api', '--allow-escape-sequences', `repos/${m[1]}/actions/jobs/${m[2]}/logs`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function triage(url, { signatures = [], read = readJobLog, errors = 6 } = {}) {
  const lines = read(url).replace(ANSI, '').split('\n').map((l) => l.replace(/^\S+Z\s/, '').trimEnd());
  const found = lines.filter((l) => ERROR_LINE.test(l));
  const known = signatures.filter((s) => lines.some((l) => new RegExp(s.match).test(l))).map(({ cause, remedy }) => ({ cause, remedy }));
  return { url, known, errors: found.slice(0, errors), tail: lines.filter(Boolean).slice(-3) };
}

export const defaultConfigPath = () => join(homedir(), '.config', 'jawsome', 'babysit-sweep.json');

function main(argv) {
  const urls = argv.filter((a) => !a.startsWith('--'));
  if (!urls.length) throw new Error('usage: triage.mjs <failing check url>...');
  const configPath = process.env.BABYSIT_SWEEP_CONFIG ?? defaultConfigPath();
  const signatures = (existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {}).signatures ?? [];
  console.log(JSON.stringify(urls.map((u) => triage(u, { signatures })), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
