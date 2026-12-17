import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { stripHeredocs, tokenize } from './rules.mjs';

export const STOP_LINES = ['green-draft', 'ready', 'merge'];
const OVERRIDE = 'ORCA_STOP_LINE_OVERRIDE';
const BOTS_HOME = `${homedir()}/.orca/bots`;

const READY_MUTATIONS = /markPullRequestReadyForReview|convertPullRequestToDraft|draft["']?\s*[:=]\s*false/;
const MERGE_MUTATIONS = /mergePullRequest|enablePullRequestAutoMerge|\/merge\b/;
const RUNNERS = new Set(['vitest', 'jest', 'playwright']);
const VALUE_FLAGS = new Set(['--filter', '-F', '--config', '-c', '--project', '--reporter', '--dir', '-C', '--workspace']);
const TARGETED = new Set(['--version', '-v', '--help', '-h', '--list', '--listTests', '-t', '--testNamePattern', '--changed', '--onlyChanged', '-o', '--findRelatedTests', '--related']);

function stopLineOf(config) {
  const line = config.stopLine ?? 'green-draft';
  return STOP_LINES.includes(line) ? line : 'green-draft';
}

const reaches = (config, level) => STOP_LINES.indexOf(stopLineOf(config)) >= STOP_LINES.indexOf(level);

function positionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') continue;
    if (VALUE_FLAGS.has(a)) i++;
    else if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

function targetRepo(tokens, cwd) {
  const flag = tokens.findIndex((t) => t === '-R' || t === '--repo');
  if (flag >= 0) return tokens[flag + 1];
  const named = tokens.find((t) => /^--repo=/.test(t)) ?? tokens.find((t) => /github\.com\/[^/]+\/[^/]+|repos\/[^/]+\/[^/]+/.test(t));
  if (named) return named.replace(/^--repo=/, '').replace(/.*(?:github\.com|repos)\//, '');
  const r = spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().replace(/^.*github\.com[:/]/, '') : '';
}

function prStateProblem(tokens, config, cwd) {
  const at = tokens.indexOf('gh');
  if (at < 0) return null;
  const [group, verb] = tokens.slice(at + 1);
  const rest = tokens.slice(at + 3);
  const text = tokens.join(' ');
  if (rest.some((t) => t === '--help' || t === '-h')) return null;
  if (!['pr', 'api'].includes(group)) return null;
  const repo = targetRepo(tokens, cwd);
  if (repo && (config.stopLineExempt ?? []).some((owner) => repo.startsWith(owner))) return null;
  const line = stopLineOf(config);
  const why = `The stop line is \`${line}\` (stopLine in the model table). Only Jason moves a PR past it: he raises stopLine, or he types the request himself.`;
  if (group === 'pr' && verb === 'ready' && !reaches(config, 'ready')) return `Do not move a PR between draft and ready. ${why}`;
  if (group === 'pr' && verb === 'merge' && !reaches(config, 'merge')) return `Do not merge. ${why}`;
  if (group === 'pr' && verb === 'create' && !reaches(config, 'ready') && !rest.some((t) => t === '--draft' || t === '-d'))
    return `Open the PR with --draft. ${why}`;
  if (group === 'api' && READY_MUTATIONS.test(text) && !reaches(config, 'ready')) return `Do not move a PR between draft and ready through the API. ${why}`;
  if (group === 'api' && MERGE_MUTATIONS.test(text) && /pulls|PullRequest/.test(text) && !reaches(config, 'merge')) return `Do not merge through the API. ${why}`;
  return null;
}

const LAUNCHERS = new Set(['npx', 'pnpx', 'bunx', 'exec', 'dlx', 'env', 'time']);

function runnerArgs(tokens) {
  let i = 0;
  while (i < tokens.length && (/^[A-Z_][A-Z0-9_]*=/.test(tokens[i]) || LAUNCHERS.has(tokens[i]))) i++;
  const head = tokens[i];
  const args = tokens.slice(i + 1);
  if (RUNNERS.has(head)) return args.filter((a, j) => !(j === 0 && ['run', 'test'].includes(a)));
  if (['pnpm', 'yarn', 'npm', 'bun'].includes(head)) {
    const script = positionals(args).find((a) => !['run', 'exec', 'dlx'].includes(a));
    if (script && RUNNERS.has(script)) return runnerArgs(args.slice(args.indexOf(script)));
    if (!script || !/^test(:|$)/.test(script)) return null;
    return args.some((a) => a === '-r' || a === '--recursive') ? [] : args.slice(args.indexOf(script) + 1);
  }
  if (head === 'nx' || head === 'turbo') {
    const rest = args.join(' ');
    if (/(^|\s)(run-many|affected)\b/.test(rest) && /(-t|--targets?)[ =][^ ]*\btest\b/.test(rest)) return [];
    if (head === 'turbo' && /(^|\s)(run\s+)?test\b/.test(rest) && !/--filter/.test(rest)) return [];
  }
  return null;
}

function suiteProblem(tokens) {
  const args = runnerArgs(tokens);
  if (!args) return null;
  if (args.some((a) => TARGETED.has(a.split('=')[0])) || positionals(args).length) return null;
  return 'Full test suites run in CI, never on this machine. Run only the tests for the files you changed (pass their paths, or --changed), push, and let CI run the rest.';
}

export function checkCommand(command, config, { cwd = process.cwd(), role = 'coordinator' } = {}) {
  const problems = [];
  for (const tokens of tokenize(stripHeredocs(command))) {
    const envOverride = tokens.find((t) => t.startsWith(`${OVERRIDE}=`));
    const prState = prStateProblem(tokens, config, cwd);
    if (prState) {
      const trusted = role === 'coordinator' && !cwd.startsWith(BOTS_HOME);
      if (!(envOverride && trusted && envOverride.length > OVERRIDE.length + 3))
        problems.push({ rule: 'stop-line', segment: tokens.join(' '), message: `${prState} In Jason's own session, prefix the command with ${OVERRIDE}="<his words>"; bots and workers cannot.` });
    }
    const suite = suiteProblem(tokens);
    if (suite) problems.push({ rule: 'ci-suite', segment: tokens.join(' '), message: suite });
  }
  return problems;
}
