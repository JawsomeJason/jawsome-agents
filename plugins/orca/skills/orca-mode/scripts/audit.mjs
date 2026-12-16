#!/usr/bin/env node
import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStart, findCalls, isRetryOrReuse, kindFor, loadConfig, tokenize } from './rules.mjs';

const USAGE = `Usage: audit.mjs <transcript.jsonl> [--role coordinator|worker] [--workers <dir>]... [--json]
Reads an agent transcript and scores every orchestration worker-start in it against the
orchestration rules. --workers searches a folder of transcripts for the workers it started
and audits them as workers.`;

const HEADROOM_GAP_S = 50;
const TOPIC = /worker|orchestrat|headroom|remote|offload|nest|helper|model|effort|opus|sonnet|haiku|fable|review|releas|worktree|skill|no-comments|deslop|unslop|session|running on/i;
const CUE = /^(?:(?:also|btw|oh|ok|and|but|yeah)[,.]?\s+)*(no\b|doesn'?t look like|are you\b|is there any way|nope|wrong|don'?t|never|stop\b|again\b|instead|why (isn'?t|aren'?t|not|can'?t|\w+ and not)|you (should|must|need|don'?t seem|aren'?t)|make sure|didn'?t we|btw\b.*\b(should|must|need)\b|.*\bMUST\b|.*\bnot allowed\b|.*\binstead\b)/i;
const RULE_WORDS = [
  ['helpers', /helper|sub-?worker|nest/i],
  ['release', /releas|clean ?up|wind|leftover/i],
  ['headroom', /headroom|ram\b|disk|memory|resources|busy slots/i],
  ['model-table', /model|effort|opus|sonnet|haiku|fable/i],
  ['placement', /remote|offload|machine|server|running on/i],
  ['skills-in-brief', /skill|no-comments|deslop|unslop|technical-writing/i],
  ['use-orchestration', /orchestration|agent tool/i],
];

function read(path) {
  const entries = [];
  const seen = new Set();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.uuid && seen.has(d.uuid)) continue;
    if (d.uuid) seen.add(d.uuid);
    entries.push(d);
  }
  return entries;
}

function blocks(d) {
  const c = d.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
}

const resultText = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => b.text ?? '').join('\n') : '');

function headroomRuns(command) {
  const runs = [];
  for (const seg of tokenize(command)) {
    const at = seg.findIndex((t) => t === 'headroom' || t.endsWith('/headroom'));
    if (at < 0) continue;
    if (seg.slice(0, at).some((t) => ['cat', 'echo', 'grep', 'brew', 'gh', 'git', 'cp', 'sed', 'vi'].includes(t))) continue;
    runs.push(seg[0] === 'ssh' ? 'remote' : 'local');
  }
  return { runs, sleep: Math.max(0, ...[...command.matchAll(/\bsleep\s+(\d+)/g)].map((m) => Number(m[1]))) };
}

function heredocBodies(command) {
  const bodies = new Map();
  const lines = command.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const before = lines[i].match(/>\s*"?([^\s"<>]+)"?\s*<<-?\s*['"]?(\w+)['"]?/);
    const after = lines[i].match(/<<-?\s*['"]?(\w+)['"]?\s*>\s*"?([^\s"<>]+)"?/);
    const [file, end] = before ? [before[1], before[2]] : after ? [after[2], after[1]] : [];
    if (!file) continue;
    const body = [];
    for (i++; i < lines.length && lines[i].trim() !== end; i++) body.push(lines[i]);
    bodies.set(file.split('/').pop(), body.join('\n'));
  }
  return bodies;
}

function reportOf(text, id) {
  if (new RegExp(`${id}[^\\n]*\\(worker_done\\)`, 'i').test(text)) return 'worker_done';
  if (new RegExp(`${id}[^\\n]*\\(escalation\\)`, 'i').test(text)) return 'escalation';
  return text.toLowerCase().includes(id) ? 'mail' : 'no mail';
}

function twoReadingsOn(window, target) {
  const hits = window.filter((w) => w.runs.includes(target));
  const count = hits.reduce((n, w) => n + w.runs.filter((r) => r === target).length, 0);
  if (count < 2) return false;
  const spread = hits.length > 1 && (hits.at(-1).ts - hits[0].ts) / 1000 >= HEADROOM_GAP_S;
  return spread || hits.some((w) => w.runs.filter((r) => r === target).length >= 2 && w.sleep >= HEADROOM_GAP_S);
}

export function audit(entries, { role = 'coordinator', config = loadConfig() } = {}) {
  const results = new Map();
  const uses = [];
  const userTexts = [];
  const counts = { escalations: 0, terminalNotFound: 0, lost: 0, corrections: [] };
  for (const d of entries) {
    for (const b of blocks(d)) {
      if (b.type === 'tool_use' && b.name === 'Bash') uses.push({ id: b.id, ts: Date.parse(d.timestamp ?? '') || null, command: b.input?.command ?? '' });
      if (b.type === 'tool_result') {
        const t = resultText(b.content);
        results.set(b.tool_use_id, t);
        counts.terminalNotFound += (t.match(/^error: terminal_not_found/gm) ?? []).length;
      }
      if (d.type === 'user' && b.type === 'text' && typeof b.text === 'string') userTexts.push({ ts: d.timestamp, text: b.text });
    }
  }
  for (const u of userTexts) {
    counts.escalations += (u.text.match(/\(escalation\) ─/g) ?? []).length;
    counts.lost += (u.text.match(/stopReason[":= ]+lost|\blost\b.*\(escalation\)|Worker (unreachable|lost)/gi) ?? []).length;
    const t = u.text.trim();
    if (/^(<|Base directory|────|\[Image|This session|\(Re-inv|Caveat|\[Orca:)/.test(t)) continue;
    if (CUE.test(t) && TOPIC.test(t)) counts.corrections.push({ ts: u.ts, rule: RULE_WORDS.find(([, re]) => re.test(t))?.[0] ?? 'other', text: t.slice(0, 160) });
  }
  const allText = userTexts.map((u) => u.text).join('\n');
  const starts = [];
  let window = [];
  for (const u of uses) {
    const h = headroomRuns(u.command);
    const calls = findCalls(u.command).filter((c) => c.verb === 'worker-start' && !c.flags['--help']);
    if (h.runs.length && !calls.length) window.push({ ts: u.ts, ...h });
    if (!calls.length) continue;
    if (h.runs.length) window.push({ ts: u.ts, ...h });
    const result = results.get(u.id) ?? '';
    const ids = [...result.matchAll(/dispatchId["'=:\s]+["']?(ctx_[0-9a-f]+)/g)].map((m) => m[1]);
    const bodies = heredocBodies(u.command);
    calls.forEach((call, i) => {
      const f = call.flags;
      const specFile = typeof f['--spec-file'] === 'string' ? f['--spec-file'].split('/').pop() : null;
      const spec = typeof f['--spec'] === 'string' ? f['--spec'] : specFile && bodies.has(specFile) ? bodies.get(specFile) : null;
      const primary = role === 'coordinator' && !isRetryOrReuse(f);
      const target = f['--on'] || (f['--environment'] && f['--environment'] !== 'local') ? 'remote' : 'local';
      const breaks = checkStart(f, { role, config, via: 'wrapper', spec, dynamic: call.dynamic }).map((p) => p.rule);
      if (primary && target === 'remote' && !twoReadingsOn(window, target)) breaks.push('headroom');
      if (primary && target === 'local' && !window.some((w) => w.runs.includes('remote'))) breaks.push('remote-first');
      const id = ids[i] ?? null;
      if (id && new RegExp(`${id}[\\s\\S]{0,400}top-level|top-level[\\s\\S]{0,200}${id}`).test(result)) breaks.push('nest');
      const outcome = !result ? 'unknown' : /backgrounded/.test(result) ? 'backgrounded' : id ? 'started' : /error|failed/i.test(result) ? 'failed' : 'unknown';
      const later = id && reportOf(allText, id);
      starts.push({ ts: u.ts ? new Date(u.ts).toISOString() : null, dispatchId: id, placement: f['--on'] ? `on ${f['--on']}` : f['--environment'] ? `environment ${f['--environment']}` : 'unpinned', worktree: f['--worktree'] ?? null, model: f['--model'] ?? null, effort: f['--effort'] ?? null, kind: kindFor(config, f['--model'], f['--effort']), primary, dynamic: call.dynamic, outcome, report: later, breaks: [...new Set(breaks)], flags: f });
    });
    window = [];
  }
  const rules = {};
  const applicable = (rule, s) => (['headroom', 'remote-first', 'primary-wrapper'].includes(rule) ? s.primary : true);
  for (const rule of ['model-effort', 'model-table', 'pin-local', 'nest', 'worker-remote', 'brief', 'headroom', 'remote-first']) {
    const pool = starts.filter((s) => applicable(rule, s));
    const broke = pool.filter((s) => s.breaks.includes(rule)).length;
    rules[rule] = { applicable: pool.length, broke, rate: pool.length ? Math.round((broke / pool.length) * 1000) / 10 : null };
  }
  const correctionsByRule = {};
  for (const c of counts.corrections) correctionsByRule[c.rule] = (correctionsByRule[c.rule] ?? 0) + 1;
  return { role, starts: starts.length, startsWithAnyBreak: starts.filter((s) => s.breaks.length).length, rules, escalations: counts.escalations, terminalNotFound: counts.terminalNotFound, lost: counts.lost, corrections: counts.corrections.length, correctionsByRule, correctionList: counts.corrections, rows: starts };
}

function headOf(path, bytes = 65536) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return '';
  }
  const buf = Buffer.alloc(bytes);
  const n = readSync(fd, buf, 0, bytes, 0);
  closeSync(fd);
  return buf.subarray(0, n).toString('utf8');
}

export function findWorkerTranscripts(dirs, ids, since) {
  const found = new Map();
  const walk = (dir, depth) => {
    let names;
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      const p = join(dir, e.name);
      if (e.isDirectory() && depth < 6) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl') && (statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since) {
        const head = headOf(p);
        const id = ids.find((x) => head.includes(`--dispatch-id ${x}`));
        if (id && !found.has(id)) found.set(id, p);
      }
    }
  };
  for (const d of dirs) walk(d, 0);
  return found;
}

function main(argv) {
  const asJson = argv.includes('--json');
  const files = [];
  const workerDirs = [];
  let role = 'coordinator';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--workers') workerDirs.push(argv[++i]);
    else if (argv[i] === '--role') role = argv[++i];
    else if (argv[i] !== '--json') files.push(argv[i]);
  }
  if (!files.length) {
    process.stdout.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const config = loadConfig();
  const out = { config: config.missing ? `missing: ${config.missing}` : 'loaded', transcripts: [] };
  for (const file of files) {
    const entries = read(file);
    const report = audit(entries, { role, config });
    out.transcripts.push({ file, ...report });
    if (workerDirs.length) {
      const ids = report.rows.map((r) => r.dispatchId).filter(Boolean);
      const first = entries.find((e) => e.timestamp)?.timestamp;
      const found = findWorkerTranscripts(workerDirs, ids, first ? Date.parse(first) : 0);
      for (const [id, path] of found) out.transcripts.push({ file: path, startedBy: id, ...audit(read(path), { role: 'worker', config }) });
    }
  }
  if (asJson) return process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  for (const t of out.transcripts) {
    process.stdout.write(`\n${t.file} (${t.role}${t.startedBy ? `, dispatch ${t.startedBy}` : ''}): ${t.starts} starts, ${t.startsWithAnyBreak} with a break\n`);
    for (const [rule, r] of Object.entries(t.rules)) if (r.applicable) process.stdout.write(`  ${rule.padEnd(14)} ${String(r.broke).padStart(3)}/${String(r.applicable).padEnd(3)} ${r.rate}%\n`);
    process.stdout.write(`  escalations ${t.escalations}, terminal_not_found ${t.terminalNotFound}, lost ${t.lost}, corrections ${t.corrections} ${JSON.stringify(t.correctionsByRule)}\n`);
  }
}

if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
