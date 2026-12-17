#!/usr/bin/env node
// Weekly watch for new Lauren Tan talks and pstack releases. As an automation --precheck it exits 0
// only when something is new, so a quiet week starts no agent. `--mark` records what was printed as seen.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const STATE = process.env.LAUREN_WATCH_STATE || join(homedir(), '.orca/runs/lauren-watch.json');
const QUERIES = ['Lauren Tan poteto', 'Lauren Tan pstack agents'].map((q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=CAI%253D`);
const PSTACK = 'michael-denyer/pstack-claude';

const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 45000 });

function videos() {
  const out = [];
  for (const q of QUERIES) {
    const r = run('yt-dlp', ['--flat-playlist', '--playlist-end', '15', '--print', '%(id)s\t%(title)s', q]);
    if (r.status !== 0) throw new Error(`yt-dlp failed: ${r.stderr.trim().split('\n').pop()}`);
    for (const line of r.stdout.trim().split('\n').filter(Boolean)) {
      const [id, title] = line.split('\t');
      if (/lauren|poteto|pstack/i.test(title)) out.push({ id: `yt:${id}`, title, url: `https://www.youtube.com/watch?v=${id}` });
    }
  }
  return out;
}

function pstackVersion() {
  const r = run('gh', ['api', `repos/${PSTACK}/contents/.claude-plugin/marketplace.json`, '-q', '.content']);
  if (r.status !== 0) throw new Error(`gh failed: ${r.stderr.trim()}`);
  const version = JSON.parse(Buffer.from(r.stdout, 'base64').toString()).plugins?.find((p) => p.name === 'pstack')?.version;
  return version ? [{ id: `pstack:${version}`, title: `pstack ${version}`, url: `https://github.com/${PSTACK}` }] : [];
}

// Search results reshuffle between calls, so an unseen id is new only if it was uploaded this week.
function uploadedThisWeek(item) {
  if (!item.id.startsWith('yt:')) return true;
  const r = run('yt-dlp', ['--skip-download', '--print', '%(upload_date)s', item.url]);
  const d = r.stdout.trim();
  return /^\d{8}$/.test(d) && Date.now() - Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`) < 8 * 864e5;
}

const seen = new Set(existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : []);
const unseen = [...videos(), ...pstackVersion()].filter((item, i, all) => !seen.has(item.id) && all.findIndex((x) => x.id === item.id) === i);
const fresh = unseen.filter(uploadedThisWeek);
for (const item of fresh) console.log(`${item.id}\t${item.title}\t${item.url}`);
const old = unseen.filter((x) => !fresh.includes(x)).map((x) => x.id);
const mark = process.argv.includes('--mark') ? fresh.map((x) => x.id) : [];
if (old.length || mark.length) {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify([...seen, ...old, ...mark]));
}
process.exit(fresh.length ? 0 : 1);
