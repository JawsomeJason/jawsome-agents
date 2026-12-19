import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const CONFIG_PATH = process.env.ORCA_MODE_CONFIG || join(homedir(), '.config', 'orca-mode', 'models.json');

const KNOWN_FLAGS = new Set(['--task', '--spec', '--spec-file', '--keep-open', '--on', '--environment', '--pairing-code', '--worktree', '--agent', '--terminal', '--task-title', '--deps', '--parent', '--model', '--effort', '--name', '--repo', '--base-branch', '--display-name', '--comment', '--setup', '--retry-of', '--timeout-ms', '--run', '--from', '--retry-request', '--item', '--for', '--json', '--full', '--help']);

const BOOLEAN_FLAGS = new Set(['--keep-open', '--json', '--full', '--help', '--here', '--dry-run', '--interrupt']);

export function loadConfig(path = CONFIG_PATH) {
  if (!existsSync(path)) return { kinds: {}, briefMustInclude: [], headroom: {}, probes: {}, missing: path };
  const config = JSON.parse(readFileSync(path, 'utf8'));
  return { kinds: {}, briefMustInclude: [], headroom: {}, probes: {}, ...config };
}

export const BOT_MODELS_PATH = process.env.ORCA_BOT_MODELS || join(homedir(), '.claude', 'orca-bot-models.json');
const BOTS_DIR = process.env.ORCA_BOTS_DIR || join(homedir(), '.orca', 'bots');

export function botPick(cwd = process.cwd()) {
  const rel = relative(BOTS_DIR, resolve(cwd));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  const folder = rel.split(sep)[0];
  try {
    const { model, effort } = JSON.parse(readFileSync(BOT_MODELS_PATH, 'utf8')).bots?.[folder] ?? {};
    return typeof model === 'string' && typeof effort === 'string' ? { folder, model, effort } : null;
  } catch {
    return null;
  }
}

export const BARRED_MODEL = 'fable';

export function barredModelProblem(model, config) {
  const id = String(model ?? '');
  if (!id.toLowerCase().includes(BARRED_MODEL)) return null;
  if ((Array.isArray(config.allowModels) ? config.allowModels : []).some((m) => String(m).toLowerCase() === id.toLowerCase())) return null;
  return `--model ${id} is refused: the user bars the ${BARRED_MODEL} model family for every worker, subagent and reviewer unless they allow it for a given use. They allow it by adding the exact model ID to "allowModels" in the model table (${CONFIG_PATH}). Pick a model from the table.`;
}

export function stripHeredocs(text) {
  const out = [];
  let end = null;
  for (const line of text.split('\n')) {
    if (end) {
      if (line.trim() === end) end = null;
      continue;
    }
    out.push(line);
    const m = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
    if (m) end = m[1];
  }
  return out.join('\n');
}

export function tokenize(text) {
  const segments = [];
  let tokens = [];
  let cur = '';
  let quote = null;
  let has = false;
  const push = () => {
    if (has) tokens.push(cur);
    cur = '';
    has = false;
  };
  const cut = () => {
    push();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < text.length) cur += text[++i];
      else cur += c;
      continue;
    }
    if (c === '$' && text[i + 1] === '(') {
      let depth = 0;
      for (; i < text.length; i++) {
        cur += text[i];
        if (text[i] === '(') depth++;
        else if (text[i] === ')' && --depth === 0) break;
      }
      has = true;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === '\\' && text[i + 1] === '\n') i++;
    else if (c === '\\' && i + 1 < text.length) {
      cur += text[++i];
      has = true;
    } else if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '(' || c === ')') cut();
    else if (c === ' ' || c === '\t') push();
    else {
      cur += c;
      has = true;
    }
  }
  cut();
  return segments;
}

function parseFlags(tokens) {
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith('--')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) flags[t.slice(0, eq)] = t.slice(eq + 1);
    else if (BOOLEAN_FLAGS.has(t) || i + 1 >= tokens.length || tokens[i + 1].startsWith('--')) flags[t] = true;
    else flags[t] = tokens[++i];
  }
  return flags;
}

export function findCalls(command) {
  const calls = [];
  for (const tokens of tokenize(stripHeredocs(command))) {
    for (const t of tokens) {
      const sub = t.indexOf('$(');
      if (sub >= 0) calls.push(...findCalls(t.slice(sub + 2, t.lastIndexOf(')'))));
    }
    const at = tokens.findIndex((t, i) => t === 'orchestration' && ['worker-start', 'send'].includes(tokens[i + 1]));
    const rm = tokens.findIndex((t, i) => t === 'worktree' && tokens[i + 1] === 'rm');
    if (at < 0 && rm >= 0) calls.push({ verb: 'worktree-rm', flags: parseFlags(tokens.slice(rm + 2)), dynamic: false, text: tokens.join(' ') });
    if (at < 0) continue;
    const verb = tokens[at + 1];
    const args = tokens.slice(at + 2);
    const flags = parseFlags(args);
    const values = new Set(Object.values(flags));
    const dynamic = args.some((t) => t.startsWith('$') && !values.has(t));
    calls.push({ verb, flags, dynamic, text: tokens.join(' ') });
  }
  return calls;
}

export function isRetryOrReuse(flags) {
  return Boolean(flags['--terminal'] || flags['--retry-of'] || flags['--help']);
}

export function kindFor(config, model, effort) {
  return Object.entries(config.kinds).find(([, k]) => k.model === model && k.effort === effort)?.[0] ?? null;
}

function tableLine(config) {
  return Object.entries(config.kinds)
    .map(([kind, k]) => `${kind}: --model ${k.model} --effort ${k.effort}`)
    .join('; ');
}

export function readSpec(flags, cwd = process.cwd()) {
  if (typeof flags['--spec'] === 'string') return flags['--spec'];
  const file = flags['--spec-file'];
  if (typeof file !== 'string' || file === '-') return null;
  const path = isAbsolute(file) ? file : resolve(cwd, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

export const PSTACK_MODELS_PATH = process.env.PSTACK_MODELS_PATH || join(homedir(), '.claude', 'pstack-models.md');

export function loadPstackModels(path = PSTACK_MODELS_PATH) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

export function barredReviewerPools(text, never) {
  if (!never.length) return [];
  const barred = new RegExp(`\\b(${never.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i');
  return text.split('\n').filter((line) => {
    const [key, ...rest] = line.split(':');
    return /\b(review|reviews|reviewers?|judges?)\b/i.test(key) && !/^strongest/i.test(key.trim()) && barred.test(rest.join(':').split('#')[0]);
  });
}

const REVIEW_WORDS = /\b(thermos|interrogate|review-pr|verifier|review(s|ing|er)?|verify the)\b/i;

export function isReviewStart(flags, { kind, spec }) {
  if (kind === 'review') return true;
  const titles = ['--task-title', '--name', '--display-name'].map((f) => flags[f]).filter((v) => typeof v === 'string');
  return REVIEW_WORDS.test([...titles, ...(spec ?? '').split('\n').filter((l) => l.trim()).slice(0, 2)].join('\n'));
}

const FIGMA_NODE = /\bfigma\b[^\n]{0,80}\b\d{2,}:\d{2,}\b|figma\.com\/[^\s)]*node-id=/i;
const VISUAL_VALUE = /\bopacity\b[^\n]{0,20}\d|\bat 0?\.\d+|#[0-9a-f]{3,8}\b|\b\d+(\.\d+)?\s?(px|rem)\b/i;
const FIGMA_READ = /\bfile [A-Za-z0-9]{15,}|figma\.com\/(design|file)\/[A-Za-z0-9]{15,}|\b(get_design_context|get_metadata|get_variable_defs|use_figma|mcp__[a-z_-]*figma)/i;

export function figmaValuesUnread(spec) {
  return FIGMA_NODE.test(spec) && VISUAL_VALUE.test(spec) && !FIGMA_READ.test(spec);
}

export function checkStart(flags, { role, config, via, spec, overrides = {}, dynamic = false, kind, pstackModels = '', bot = null }) {
  const problems = [];
  const add = (rule, message) => problems.push({ rule, message });
  if (flags['--help']) return problems;
  const reuse = isRetryOrReuse(flags);
  const remote = Boolean(flags['--on']) || (typeof flags['--environment'] === 'string' && flags['--environment'] !== 'local');
  const helperRole = role === 'worker' || role === 'sub-orchestrator';

  const unknown = Object.keys(flags).filter((f) => !KNOWN_FLAGS.has(f));
  if (unknown.length) add('unknown-flag', `This start has no ${unknown.join(', ')} option. Check the start command's --help; a brief goes in --spec-file <path>.`);
  if (!flags['--task'] && !flags['--spec'] && !flags['--spec-file'] && !flags['--retry-of']) add('spec', 'Pass the brief with --spec-file <path> (or --spec, or --task for an existing task).');
  if (!reuse && (!flags['--model'] || !flags['--effort'])) {
    add('model-effort', `Pass both --model and --effort; without them the worker runs on the app default. Pick from the table: ${tableLine(config)}.`);
  } else if (!reuse && bot && (flags['--model'] !== bot.model || flags['--effort'] !== bot.effort)) {
    add('bot-pick', `--model ${flags['--model']} --effort ${flags['--effort']} differs from the ${bot.folder} bot's pick (--model ${bot.model} --effort ${bot.effort}). Harness owns each bot's model and effort (skills/bot-models in Harness's home), so a bot's workers run on its pick. Drop --model and --effort, or pass the pick.`);
  } else if (!reuse && !bot && !overrides.model && Object.keys(config.kinds).length && !kindFor(config, flags['--model'], flags['--effort'])) {
    add('model-table', `--model ${flags['--model']} --effort ${flags['--effort']} is not a pair in the model table. Use one of: ${tableLine(config)}. If the user named this model, start through the wrapper with --override-model "<the user's words>".`);
  }
  const barred = barredModelProblem(flags['--model'], config);
  if (barred) add('model-barred', `${barred} --override-model does not lift this.`);
  if (helperRole && remote) {
    add('worker-remote', 'A worker cannot place work on another environment. Write the brief to a file and send it to your coordinator with `orchestration ask` ("Start this on <environment>: <brief path>"); the coordinator starts it there and nests it under you.');
  }
  if (!dynamic && !remote && flags['--environment'] !== 'local' && !reuse) {
    add('pin-local', 'Add --environment local. Without it the start follows ORCA_ENVIRONMENT or a pairing code in the shell and can land on another Orca.');
  }
  const worktree = flags['--worktree'];
  if (!reuse && worktree === 'new-top-level' && !overrides.topLevel) {
    add('nest', 'Use --worktree new-child (or current) so the new worktree nests under its parent in Orca. A top-level worktree hides who owns it, and wind-down misses it.');
  }
  if (!reuse && helperRole && worktree === undefined) {
    add('nest', 'Pass --worktree new-child --name <short-name> (or --worktree current) so the helper nests under you.');
  }
  if (role === 'coordinator' && via === 'hook' && !reuse) {
    add('primary-wrapper', `Start primary workers through the wrapper: node ${WRAPPER} start -- <the same worker-start arguments>. It reads headroom twice on each remote environment, tries remote environments before this one, falls back to this one with no reading, nests the worktree and checks the model table.`);
  }
  if (isReviewStart(flags, { kind: kind ?? kindFor(config, flags['--model'], flags['--effort']), spec })) {
    const r = config.kinds.review;
    const fix = `Use the review kind's model from the model table${r ? ` (--model ${r.model} --effort ${r.effort})` : ''}.`;
    const never = config.reviewNever ?? [];
    const model = String(flags['--model'] ?? '').toLowerCase();
    if (never.some((m) => model.includes(m.toLowerCase()))) add('review-model', `A review worker never runs on a model the table's reviewNever lists (--model ${flags['--model']}), and --override-model does not lift this. ${fix}`);
    const pools = barredReviewerPools(pstackModels, never);
    if (pools.length) add('pstack-pool', `The pstack model sheet lists a reviewNever model in a reviewer or judge pool (${pools.join('; ')}), so an inline review can fan out to it. Remove that model from those lines, then start again.`);
  }
  const must = config.briefMustInclude || [];
  if (!reuse && spec != null && must.length) {
    const missing = must.filter((s) => !spec.includes(s));
    if (missing.length) add('brief', `The brief is missing required text: ${missing.join(', ')}. Rebuild it from the current rules before you start the worker.`);
  }
  if (!reuse && spec != null && figmaValuesUnread(spec)) {
    add('figma-values', 'The brief names a Figma node and quotes opacities, colors or sizes, but not the Figma file key or a Figma tool by name. Read the node yourself (get_design_context), then quote its values with the file key; or name the Figma tools the worker must call (get_design_context) and drop values you did not read. Values taken from a reviewer note are not a spec.');
  }
  return problems;
}

export function checkDone(helpers) {
  const open = helpers.filter((h) => h.terminalState !== 'released');
  if (!open.length) return [];
  const list = open.map((h) => `${h.dispatchId} (${h.state}, ${h.terminalState})`).join(', ');
  return [
    {
      rule: 'helpers-released',
      message: `Release your helpers before worker_done: ${list}. Wait for each one's worker_done, run \`orchestration worker-release --dispatch <id> --environment local\`, then list your helper tree in the worker_done body.`,
    },
  ];
}

export function checkServers(rows, fix) {
  if (!rows.length) return [];
  const list = rows.map((r) => `port ${r.port} (pid ${r.pid}, in ${r.cwd})`).join('; ');
  return [{ rule: 'servers-running', message: `A server still listens in the worktree: ${list}. Stop it first with \`node ${WRAPPER} release ${fix}\`; left running it outlives the worktree and keeps its port.` }];
}

export const WRAPPER = fileURLToPath(new URL('./orca-mode.mjs', import.meta.url));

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

const PR_VALUE_FLAGS = new Set(['-R', '--repo', '--match-head-commit', '-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email']);

function targetPr(tokens, repo) {
  const at = tokens.indexOf('gh');
  if (tokens[at + 1] === 'api') {
    const args = tokens.slice(at + 2);
    const endpoint = positionals(args.filter((t, i) => !['-X', '--method', '-f', '-F', '--field', '--raw-field', '-H', '--header', '--jq', '-q'].includes(args[i - 1]))).find(Boolean) ?? '';
    const m = endpoint.match(/^\/?repos\/([^/]+\/[^/]+)\/pulls\/(\d+)(?:\/|$)/);
    return m ? `${m[1]}#${m[2]}` : null;
  }
  const rest = tokens.slice(at + 3);
  let arg;
  for (let i = 0; i < rest.length; i++) {
    if (PR_VALUE_FLAGS.has(rest[i])) i++;
    else if (!rest[i].startsWith('-')) { arg = rest[i]; break; }
  }
  const url = arg?.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (url) return `${url[1]}#${url[2]}`;
  return arg && /^\d+$/.test(arg) && repo ? `${repo}#${arg}` : null;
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
  if (repo && (config.stopLineExempt ?? []).some((prefix) => `${repo}/`.startsWith(prefix.replace(/\/?$/, '/')))) return null;
  const trial = targetPr(tokens, repo);
  if (trial && (config.stopLineTrial ?? []).includes(trial)) return null;
  const line = stopLineOf(config);
  const exempt = (config.stopLineExempt ?? []).join(', ');
  const why = /^[\w.-]+\/[\w.-]+$/.test(repo)
    ? `The stop line is \`${line}\` (stopLine in the model table). Only the user moves a PR past it, by raising stopLine or asking in their own session.`
    : `The hook could not determine the repo from the command, so it cannot see whether the repo is exempt. Pass -R <owner/repo> as a literal owner/repo, not a shell variable. The stopLineExempt prefixes are ${exempt || 'none'}.`;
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
    if (head === 'turbo' && /(^|\s)(run\s+)?test\b/.test(rest)) return [];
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
    const prState = prStateProblem(tokens, config, cwd);
    if (prState) {
      const words = tokens.find((t) => t.startsWith(`${OVERRIDE}=`))?.slice(OVERRIDE.length + 1).trim();
      const trusted = role === 'coordinator' && !cwd.startsWith(BOTS_HOME);
      if (!(words && trusted))
        problems.push({ rule: 'stop-line', segment: tokens.join(' '), message: `${prState} In the user's own session, prefix the command with ${OVERRIDE}="<their words>"; bots and workers cannot.` });
    }
    const suite = suiteProblem(tokens);
    if (suite) problems.push({ rule: 'ci-suite', segment: tokens.join(' '), message: suite });
  }
  return problems;
}
