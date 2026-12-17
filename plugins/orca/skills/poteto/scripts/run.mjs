#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STAGES = ['intake', 'split', 'build', 'verify', 'pr-loop', 'handover', 'stopped'];
export const TOUCH_KINDS = ['correction', 'nudge', 'approval', 'decision'];
const HANDOVER = ['changed', 'proof', 'risk', 'unsure'];
const RUNS = () => process.env.POTETO_RUNS_DIR || join(homedir(), '.orca/runs');
const USAGE = `Usage: run.mjs <verb> [args]
  new <chat text | Jira key | plan file path>   Start a run record; prints its id
  show <id>                                     Print the record as JSON
  list                                          One line per run: id, stage, owner, waiting on
  set <id> --stage <s> --owner <o> [--waiting <who>] [--evidence <text>] [--link <url>]
  unit <id> --branch <b> [--title <t>] [--pr <url>] [--owner <o>]   Add or update one unit of work
  touch <id> --kind <correction|nudge|approval|decision> --text <what Jason typed>
  handover <id> --changed <t> --proof <t> --risk <t> --unsure <t>   Record the hand-over; all four required
  card <id>                                     Print the hand-over Jason reads, refusing an incomplete one`;

export function planOf(input, cwd = process.cwd()) {
  const text = input.trim();
  if (/^[A-Z][A-Z0-9]+-\d+$/.test(text)) return { kind: 'jira', ref: text };
  const path = resolve(cwd, text.replace(/^~(?=\/)/, homedir()));
  if (!text.includes('\n') && existsSync(path)) return { kind: 'file', ref: path };
  return { kind: 'chat', ref: null, text };
}

const file = (id) => join(RUNS(), id, 'record.json');
const now = () => new Date().toISOString();

export function load(id) {
  if (!existsSync(file(id))) throw new Error(`no run ${id} under ${RUNS()}`);
  return JSON.parse(readFileSync(file(id), 'utf8'));
}

function save(record) {
  mkdirSync(join(RUNS(), record.id), { recursive: true });
  writeFileSync(file(record.id), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export function create(input, { cwd, at = now() } = {}) {
  const plan = planOf(input, cwd);
  const slug = (plan.ref ?? plan.text).replace(/.*\//, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32).replace(/-+$/, '');
  const id = `${at.slice(0, 10)}-${slug || 'plan'}`;
  if (existsSync(file(id))) return load(id);
  return save({ id, createdAt: at, plan, repo: null, base: null, stage: 'intake', owner: 'poteto', waitingOn: null, units: [], evidence: [], touches: [], handover: null });
}

export function advance(id, { stage, owner, waiting = null, evidence, link }) {
  if (!STAGES.includes(stage)) throw new Error(`stage must be one of ${STAGES.join(', ')}`);
  if (!owner) throw new Error('--owner is required: a cold reader must know who holds the run');
  const record = load(id);
  Object.assign(record, { stage, owner, waitingOn: waiting });
  if (evidence) record.evidence.push({ at: now(), stage, what: evidence, link: link ?? null });
  return save(record);
}

export function unit(id, { branch, title, pr, owner }) {
  if (!branch) throw new Error('--branch is required: it names the unit');
  const record = load(id);
  const u = record.units.find((x) => x.branch === branch) ?? record.units[record.units.push({ branch, title: null, pr: null, owner: null }) - 1];
  Object.assign(u, Object.fromEntries(Object.entries({ title, pr, owner }).filter(([, v]) => v)));
  return save(record);
}

export function touch(id, { kind, text }) {
  if (!TOUCH_KINDS.includes(kind)) throw new Error(`kind must be one of ${TOUCH_KINDS.join(', ')}`);
  const record = load(id);
  record.touches.push({ at: now(), stage: record.stage, kind, text });
  return save(record);
}

export function handover(id, fields) {
  const missing = HANDOVER.filter((k) => !fields[k]?.trim());
  if (missing.length) throw new Error(`a hand-over needs all four parts; missing: ${missing.join(', ')}`);
  const record = load(id);
  record.handover = Object.fromEntries(HANDOVER.map((k) => [k, fields[k].trim()]));
  return save(record);
}

export function card(record) {
  if (!record.handover) throw new Error(`run ${record.id} has no hand-over yet; record one with: run.mjs handover ${record.id} ...`);
  const prs = record.units.filter((u) => u.pr).map((u) => u.pr);
  const h = record.handover;
  return [
    `${record.id}  ${prs.join(' ') || '(no PR)'}`,
    `Changed: ${h.changed}`,
    `Proof:   ${h.proof}`,
    `Risk:    ${h.risk}`,
    `Unsure:  ${h.unsure}`,
    `Touches: ${record.touches.length} (${TOUCH_KINDS.map((k) => `${k} ${record.touches.filter((t) => t.kind === k).length}`).join(', ')})`,
  ].join('\n');
}

function flags(args) {
  const out = {};
  for (let i = 0; i < args.length; i++) if (args[i].startsWith('--')) out[args[i].slice(2)] = args[++i];
  return out;
}

function main([verb, ...args]) {
  const id = args[0];
  const f = flags(args.slice(1));
  switch (verb) {
    case 'new':
      return console.log(create(args.join(' ')).id);
    case 'show':
      return console.log(JSON.stringify(load(id), null, 2));
    case 'list':
      if (!existsSync(RUNS())) return;
      for (const d of readdirSync(RUNS()).filter((d) => existsSync(file(d)))) {
        const r = load(d);
        console.log(`${r.id}\t${r.stage}\t${r.owner}\t${r.waitingOn ?? '-'}`);
      }
      return;
    case 'set':
      return void advance(id, f);
    case 'unit':
      return void unit(id, f);
    case 'touch':
      return void touch(id, f);
    case 'handover':
      return void handover(id, f);
    case 'card':
      return console.log(card(load(id)));
    default:
      console.log(USAGE);
      process.exitCode = verb ? 2 : 0;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
