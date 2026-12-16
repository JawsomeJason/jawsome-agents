#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { splitChecks } from './decide.mjs';
import { defaultConfigPath, readConfig } from './sweep.mjs';

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const ERROR_LINE = /##\[error\]|(^|\s)error(\s|:)|Error:|FAIL\b|exit code [1-9]/;
// The runner's closing line says only that some step failed, so it names no cause.
const GENERIC = /Process completed with exit code \d+/;
const JOB = /github\.com\/([^/]+\/[^/]+)\/actions\/runs\/\d+\/job\/(\d+)/;

export function readJobLog(url) {
  const m = JOB.exec(url);
  if (!m) throw new Error(`cannot read a job from ${url}`);
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' };
  return execFileSync('gh', ['api', '--allow-escape-sequences', `repos/${m[1]}/actions/jobs/${m[2]}/logs`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The same failure in another run, checkout or minute gives the same short hash. */
export function fingerprint(line) {
  const norm = line
    .replace(/^##\[error\]/, '')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?|\b\d\d:\d\d:\d\d(\.\d+)?\b/g, 'T')
    .replace(/(?:[A-Za-z]:)?(?:\/[^\s/:'"()]+)+\/(?=[^\s/]+)/g, '/')
    .replace(/\b[0-9a-f]{7,}\b/gi, 'H')
    .replace(/\d+/g, 'N')
    .trim();
  return createHash('sha1').update(norm).digest('hex').slice(0, 10);
}

export function triage(url, { signatures = [], read = readJobLog, errors = 6 } = {}) {
  const lines = read(url).replace(ANSI, '').split('\n').map((l) => l.replace(/^\S+Z\s/, '').trimEnd());
  const found = lines.filter((l) => ERROR_LINE.test(l));
  const matched = signatures.filter((s) => lines.some((l) => new RegExp(s.match).test(l)));
  const first = found.find((l) => !GENERIC.test(l)) ?? found[0];
  return { url, fingerprint: first ? fingerprint(first) : null, known: matched.map(({ cause, remedy }) => ({ cause, remedy })), signature: matched[0] ?? null, errors: found.slice(0, errors), tail: lines.filter(Boolean).slice(-3) };
}

/** Adds fingerprint, errors and signature to each counted failing check, reading each job's log once. */
export function triageSnapshot(snapshot, { config = {}, cacheDir, read = readJobLog } = {}) {
  if (cacheDir) mkdirSync(cacheDir, { recursive: true });
  for (const row of snapshot.prs) {
    for (const check of splitChecks(row.checks ?? [], config).counted) {
      const job = check.bucket === 'fail' && check.url && JOB.exec(check.url)?.[2];
      if (!job) continue;
      const cached = cacheDir && join(cacheDir, `${job}.json`);
      let t;
      if (cached && existsSync(cached)) t = JSON.parse(readFileSync(cached, 'utf8'));
      else {
        try {
          t = triage(check.url, { signatures: config.signatures, read });
        } catch (error) {
          t = { fingerprint: null, errors: [`could not read the log: ${error.message.split('\n')[0]}`], signature: null };
        }
        if (cached && t.url) writeFileSync(cached, JSON.stringify(t));
      }
      if (t.fingerprint) check.fingerprint = t.fingerprint;
      check.errors = t.errors;
      if (t.signature) check.signature = t.signature;
    }
  }
  return snapshot;
}

function main(argv) {
  const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const config = readConfig(at('--config') ?? process.env.BABYSIT_SWEEP_CONFIG ?? defaultConfigPath());
  if (at('--in')) {
    console.log(JSON.stringify(triageSnapshot(JSON.parse(readFileSync(at('--in'), 'utf8')), { config, cacheDir: at('--cache') }), null, 2));
    return;
  }
  const urls = argv.filter((a) => !a.startsWith('--') && a !== at('--config'));
  if (!urls.length) throw new Error('usage: triage.mjs <failing check url>... | triage.mjs --in <snapshot.json> [--cache <dir>]');
  console.log(JSON.stringify(urls.map((u) => triage(u, { signatures: config.signatures })), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
