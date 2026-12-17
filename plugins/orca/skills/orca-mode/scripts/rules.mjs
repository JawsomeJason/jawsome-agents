import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const CONFIG_PATH = process.env.ORCA_MODE_CONFIG || join(homedir(), '.config', 'orca-mode', 'models.json');

const KNOWN_FLAGS = new Set(['--task', '--spec', '--spec-file', '--keep-open', '--on', '--environment', '--pairing-code', '--worktree', '--agent', '--terminal', '--task-title', '--deps', '--parent', '--model', '--effort', '--name', '--repo', '--base-branch', '--display-name', '--comment', '--setup', '--retry-of', '--timeout-ms', '--run', '--from', '--retry-request', '--item', '--for', '--json', '--full', '--help']);

const BOOLEAN_FLAGS = new Set(['--keep-open', '--json', '--full', '--help', '--here', '--dry-run', '--interrupt']);

export function loadConfig(path = CONFIG_PATH) {
  if (!existsSync(path)) return { kinds: {}, briefMustInclude: [], headroom: {}, probes: {}, missing: path };
  const config = JSON.parse(readFileSync(path, 'utf8'));
  return { kinds: {}, briefMustInclude: [], headroom: {}, probes: {}, ...config };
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

export function checkStart(flags, { role, config, via, spec, overrides = {}, dynamic = false }) {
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
  } else if (!reuse && !overrides.model && Object.keys(config.kinds).length && !kindFor(config, flags['--model'], flags['--effort'])) {
    add('model-table', `--model ${flags['--model']} --effort ${flags['--effort']} is not a pair in the model table. Use one of: ${tableLine(config)}. If the user named this model, start through the wrapper with --override-model "<the user's words>".`);
  }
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
  const must = config.briefMustInclude || [];
  if (!reuse && spec != null && must.length) {
    const missing = must.filter((s) => !spec.includes(s));
    if (missing.length) add('brief', `The brief is missing required text: ${missing.join(', ')}. Rebuild it from the current rules before you start the worker.`);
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
