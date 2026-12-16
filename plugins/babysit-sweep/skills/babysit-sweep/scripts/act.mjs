#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readJobLog } from './triage.mjs';
import { defaultConfigPath, readConfig } from './sweep.mjs';

export function gh(args) {
  const env = { ...process.env, GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1' };
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const split = (pr) => {
  const [repo, number] = pr.split('#');
  return { repo, number };
};
const runIds = (urls = []) => [...new Set(urls.map((u) => /\/actions\/runs\/(\d+)/.exec(u)?.[1]).filter(Boolean))];
const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Snapshot names in the log that no file this pull request changed under `paths` explains. */
export function unexplained(log, files, { snapshot, paths }) {
  const names = [...new Set([...log.matchAll(new RegExp(snapshot, 'g'))].map((m) => m[1]))];
  if (!names.length) return ['no snapshot names found in the log'];
  const mine = files.filter((f) => f.startsWith(paths)).map(squash);
  return names.filter((n) => !mine.some((f) => f.includes(squash(n))));
}

const WRITES = {
  'update-branch': ({ repo, number }, _a, run) => run(['pr', 'update-branch', number, '-R', repo]),
  'rerun-held': ({ repo }, a, run, read) => {
    const ids = read(['api', `repos/${repo}/actions/runs?head_sha=${a.headSha}&status=action_required`, '--jq', '.workflow_runs[].id']).split('\n').filter(Boolean);
    if (!ids.length) throw new Error('no workflow run is held at this head');
    for (const id of ids) run(['run', 'rerun', id, '-R', repo]);
    return `reran ${ids.length} held run${ids.length === 1 ? '' : 's'}`;
  },
  'rerun-failed': ({ repo }, a, run) => {
    const ids = runIds(a.urls);
    if (!ids.length) throw new Error('no workflow run behind the failing checks');
    for (const id of ids) run(['run', 'rerun', id, '--failed', '-R', repo]);
    return `reran the failed jobs of ${ids.length} run${ids.length === 1 ? '' : 's'}`;
  },
  'approve-expected': ({ repo, number }, a, run, read, { config, readLog }) => {
    const approval = (config.approvals ?? []).find((x) => x.repo === repo && a.checks?.includes(x.check));
    if (!approval) throw new Error('no approval in the config for this check');
    const files = read(['api', '--paginate', `repos/${repo}/pulls/${number}/files`, '--jq', '.[].filename']).split('\n');
    const left = (a.urls ?? []).flatMap((u) => unexplained(readLog(u), files, approval));
    if (left.length || !a.urls?.length) throw new Error(`not every failing snapshot is this pull request's own: ${left.slice(0, 5).join(', ') || 'no log'}`);
    run(['pr', 'comment', number, '-R', repo, '--body', approval.comment]);
    return `posted ${approval.comment}`;
  },
};

export function act(actions, { read = gh, write = gh, dryRun = false, config = {}, readLog = readJobLog, now = () => new Date().toISOString() } = {}) {
  const entries = [];
  for (const a of actions.filter((x) => x.lane === 'script')) {
    const pr = split(a.pr);
    const entry = (result, detail) => entries.push({ at: now(), key: a.key, pr: a.pr, headSha: a.headSha, kind: a.kind, ...(a.fingerprint ? { fingerprint: a.fingerprint } : {}), result, ...(detail ? { detail } : {}) });
    try {
      // Another session may have pushed since the sweep; writing then would act on a head nobody looked at.
      const head = read(['api', `repos/${pr.repo}/pulls/${pr.number}`, '--jq', '.head.sha']);
      if (head !== a.headSha) {
        entry('skipped-moved', `head is ${head.slice(0, 12)}`);
        continue;
      }
      const run = dryRun ? (args) => console.error(`would run: gh ${args.join(' ')}`) : write;
      const detail = WRITES[a.kind](pr, a, run, read, { config, readLog });
      entry('done', typeof detail === 'string' ? detail : undefined);
    } catch (error) {
      entry('failed', String(error.stderr ?? '').trim().split('\n')[0] || error.message.split('\n')[0]);
    }
  }
  return entries;
}

function main(argv) {
  const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const actions = JSON.parse(readFileSync(at('--in') ?? 0, 'utf8'));
  const ledger = at('--ledger');
  const dryRun = argv.includes('--dry-run');
  if (!dryRun && !ledger) throw new Error('pass --ledger <ledger.jsonl>, or --dry-run');
  let entries;
  if (at('--record')) {
    // A model-lane action reports back here, so the ledger sees every round.
    const a = actions.find((x) => x.key === at('--record'));
    if (!a) throw new Error(`no action with key ${at('--record')}`);
    if (!['done', 'failed'].includes(at('--result'))) throw new Error('--result must be done or failed');
    entries = [{ at: new Date().toISOString(), key: a.key, pr: a.pr, headSha: a.headSha, kind: a.kind, ...(a.fingerprint ? { fingerprint: a.fingerprint } : {}), result: at('--result'), ...(at('--detail') ? { detail: at('--detail') } : {}) }];
  } else entries = act(actions, { dryRun, config: readConfig(at('--config') ?? process.env.BABYSIT_SWEEP_CONFIG ?? defaultConfigPath()) });
  if (!dryRun) for (const e of entries) appendFileSync(ledger, `${JSON.stringify(e)}\n`);
  console.log(JSON.stringify(entries, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
