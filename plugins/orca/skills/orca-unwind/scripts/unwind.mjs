#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = `unwind.mjs <verb> [flags]

Verbs, each a dry run unless --apply:
  mail           Ask each live primary worker to wrap up, then wait for its worker_done.
  settle         Stop idle workers, release every settled dispatch, list what stays unreleased.
  sort           Sort every worktree on this machine into safe, backup and leave. Never acts.
  remove         sort, then back up, remove, prune and delete cache-only folders.
  prove-bundles  Create each bundle remove would create in a temp folder, restore it, compare, delete.

Flags:
  --apply               Act. Without it nothing changes.
  --run <run_id>        Limit to one Run. Default: the Run bound to this terminal, else all.
  --keep <path>         Never touch this worktree. Repeatable. The worktree holding the cwd is always kept.
  --include <path>      Treat this worktree as part of the run. Repeatable.
  --notes <dir>         Where a trial-migration diff goes. Default: the backup folder.
  --backup-root <dir>   Default: ~/backups. Bundles go under <root>/<YYYY-MM-DD>/.
  --wait-minutes <n>    mail: how long to wait for worker_done. Default 30.
  --no-fetch            Skip git fetch. Remote refs may be stale.

Output: one JSON document on stdout (references/schemas/unwind.schema.json).`;

const ORCA = process.env.ORCA_CLI_COMMAND || 'orca';
const MODE = fileURLToPath(new URL('../../orca-mode/scripts/orca-mode.mjs', import.meta.url));
const SETTLED = new Set(['succeeded', 'failed', 'stopped', 'canceled', 'cancelled', 'abandoned']);
const CACHE_DIRS = new Set(['node_modules', '.cache', '.turbo', '.next', '.vite', '.parcel-cache', '.pnpm-store', 'storybook-static', 'coverage', '.eslintcache', 'styled-system']);
const CACHE_FILES = new Set(['.DS_Store']);
const WRAP_UP = 'The coordinator is winding this run down to its own session. Finish only what is mid-push and start nothing new: push every branch you or your helpers touched and leave each worktree clean. Then release all your helpers, stop only the processes you started, and send worker_done listing each branch or PR you own, its state, and anything unfinished.';

function parseArgs(argv) {
  const o = { verb: argv[0], apply: false, keep: [], include: [], waitMinutes: 30, fetch: true, backupRoot: join(homedir(), 'backups') };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--apply') o.apply = true;
    else if (a === '--no-fetch') o.fetch = false;
    else if (a === '--run') o.run = next();
    else if (a === '--keep') o.keep.push(real(next()));
    else if (a === '--include') o.include.push(real(next()));
    else if (a === '--notes') o.notes = resolve(next());
    else if (a === '--backup-root') o.backupRoot = resolve(next());
    else if (a === '--wait-minutes') o.waitMinutes = Number(next());
    else throw new Error(`unknown flag ${a}`);
  }
  if (!Number.isFinite(o.waitMinutes) || o.waitMinutes < 0) throw new Error('--wait-minutes takes a number');
  return o;
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() || r.error?.message || '' };
}

function git(cwd, ...args) {
  const r = sh('git', ['-C', cwd, ...args]);
  return r.ok ? r.out : null;
}

function gitEnv(cwd, env, ...args) {
  const r = sh('git', ['-C', cwd, ...args], { env: { ...process.env, ...env } });
  if (!r.ok) throw new Error(`git ${args.join(' ')}: ${r.err}`);
  return r.out;
}

function orca(args) {
  const r = sh(ORCA, [...args, '--json']);
  let doc;
  try {
    doc = JSON.parse(r.out);
  } catch {
    return { ok: false, error: { code: 'not_json', message: r.err || r.out.slice(0, 300) } };
  }
  return doc.ok === false ? { ok: false, error: doc.error } : { ok: true, result: doc.result ?? doc };
}

function stopServers(path) {
  if (!existsSync(MODE)) throw new Error(`orca-mode is not installed beside orca-unwind, so servers in ${path} cannot be stopped first`);
  const r = sh(process.execPath, [MODE, 'release', path, '--json']);
  try {
    return JSON.parse(r.out).stopped ?? [];
  } catch {
    throw new Error(`orca-mode release ${path}: ${r.err || r.out.slice(0, 300)}`);
  }
}

const real = (p) => (p && existsSync(p) ? realpathSync(p) : p && resolve(p));
const pathOf = (workspaceId) => (workspaceId ? real(workspaceId.slice(workspaceId.indexOf('::') + 2)) : null);

function toDispatch(w) {
  const p = w.projection || {};
  return {
    id: w.dispatchId,
    taskId: w.taskId,
    parentTaskId: p.parent?.taskId ?? null,
    state: w.workerState ?? w.state,
    terminalState: w.terminalState,
    activity: p.stage?.activity ?? null,
    liveness: p.liveness?.verdict ?? w.liveness ?? null,
    host: p.host?.kind ?? w.host ?? null,
    path: pathOf(p.workspace?.id ?? w.resource?.worktreeId ?? w.workspace),
  };
}

const isSettled = (d) => SETTLED.has(d.state);
const holdsWorktree = (d) => !isSettled(d) || d.liveness === 'live';
const helpersOf = (d, all) => all.filter((h) => h.parentTaskId && h.parentTaskId === d.taskId);

function listDispatches(o) {
  const rows = [];
  let cursor;
  do {
    const args = ['orchestration', 'worker-list', '--full', '--limit', '100'];
    if (o.run) args.push('--run', o.run);
    if (cursor) args.push('--cursor', cursor);
    const r = orca(args);
    if (!r.ok) throw new Error(`worker-list: ${r.error?.code} ${r.error?.message}`);
    rows.push(...(r.result.workers || []));
    cursor = r.result.page?.nextCursor ?? r.result.nextCursor;
  } while (cursor);
  return rows.map(toDispatch);
}

function listOrcaWorktrees() {
  const r = orca(['worktree', 'list']);
  if (!r.ok) throw new Error(`worktree list: ${r.error?.code} ${r.error?.message}`);
  if (r.result.truncated) throw new Error('worktree list is truncated; Orca did not return every worktree');
  return (r.result.worktrees || r.result).filter((w) => w.path && !w.isBare);
}

function gitWorktrees(mainPath) {
  const out = git(mainPath, 'worktree', 'list', '--porcelain');
  if (!out) return [];
  return out
    .split('\n\n')
    .map((block) => {
      const f = Object.fromEntries(block.split('\n').map((l) => [l.split(' ')[0], l.slice(l.indexOf(' ') + 1)]));
      return { path: f.worktree, branch: f.branch?.replace('refs/heads/', '') ?? '', prunable: 'prunable' in f };
    })
    .filter((w) => w.path);
}

function freeBytes() {
  const s = statfsSync(homedir());
  return s.bavail * s.bsize;
}

function defaultRef(cwd, remote) {
  const head = git(cwd, 'symbolic-ref', '-q', '--short', `refs/remotes/${remote}/HEAD`);
  if (head && git(cwd, 'rev-parse', '-q', '--verify', `refs/remotes/${head}`)) return head;
  for (const b of ['main', 'master', 'trunk']) if (git(cwd, 'rev-parse', '-q', '--verify', `refs/remotes/${remote}/${b}`)) return `${remote}/${b}`;
  return null;
}

function forgeState(cwd, branch, head) {
  const r = sh('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'state,headRefOid', '-q', `map(select(.headRefOid == "${head}")) | .[0].state // ""`], { cwd, timeout: 20000 });
  return r.ok && r.out ? r.out : null;
}

export function gitFacts(path) {
  const branch = git(path, 'branch', '--show-current') || '';
  const head = git(path, 'rev-parse', 'HEAD');
  const status = git(path, 'status', '--porcelain', '--untracked-files=all');
  const dirty = status === null ? null : status.split('\n').filter(Boolean).length;
  const remote = (branch && git(path, 'config', `branch.${branch}.remote`)) || (git(path, 'remote') || '').split('\n')[0] || null;
  const facts = { branch, head, dirty, remote, defaultRef: null, ahead: null, onRemote: false, sameTree: false, patchesUpstream: false, inDefault: false, pr: null };
  if (!head || !remote) return facts;
  facts.defaultRef = defaultRef(path, remote);
  facts.onRemote = Boolean(git(path, 'branch', '-r', '--contains', head));
  const upstream = branch && git(path, 'rev-parse', '-q', '--verify', `refs/remotes/${remote}/${branch}`) ? `${remote}/${branch}` : null;
  if (upstream) {
    facts.sameTree = git(path, 'rev-parse', 'HEAD^{tree}') === git(path, 'rev-parse', `${upstream}^{tree}`);
    const cherry = git(path, 'cherry', upstream, 'HEAD');
    facts.patchesUpstream = cherry !== null && !cherry.split('\n').some((l) => l.startsWith('+'));
  }
  if (facts.defaultRef) {
    const ahead = git(path, 'rev-list', '--count', `${facts.defaultRef}..HEAD`);
    facts.ahead = ahead === null ? null : Number(ahead);
    const merged = git(path, 'merge-tree', '--write-tree', facts.defaultRef, 'HEAD');
    facts.inDefault = merged !== null && merged.split('\n')[0] === git(path, 'rev-parse', `${facts.defaultRef}^{tree}`);
  }
  if (branch && facts.ahead) facts.pr = forgeState(path, branch, head);
  return facts;
}

function classify(wt, ctx) {
  const leave = (reason) => ({ bin: 'leave', reason });
  if (ctx.keep.some((k) => k === wt.path)) return leave('coordinator or --keep');
  if (wt.isMain) return leave('main checkout of its repo');
  if (!ctx.inRun(wt)) return leave('not created by this run');
  for (const owner of ctx.dispatches.filter((d) => d.path === wt.path)) {
    if (holdsWorktree(owner)) return leave(`owned by live dispatch ${owner.id} (${owner.state}, ${owner.liveness})`);
    const helper = helpersOf(owner, ctx.dispatches).find(holdsWorktree);
    if (helper) return leave(`helper ${helper.id} of owner ${owner.id} is still live`);
  }
  if (!existsSync(wt.path)) return { bin: 'safe', reason: 'folder already gone; prune only' };
  const f = ctx.facts(wt.path);
  if (!f.head || f.dirty === null) return leave('git cannot read HEAD or status');
  if (f.dirty) return { bin: 'backup', kind: f.ahead === 0 ? 'diff' : 'bundle', reason: `${f.dirty} uncommitted change(s)${f.ahead ? ` on ${f.ahead} commit(s) beyond ${f.defaultRef}` : ''}`, facts: f };
  if (f.onRemote) return { bin: 'safe', reason: 'clean and HEAD is on a remote branch', facts: f };
  if (f.sameTree) return { bin: 'safe', reason: `clean and same tree as ${f.remote}/${f.branch}`, facts: f };
  if (f.ahead === 0) return { bin: 'safe', reason: `clean with no commits beyond ${f.defaultRef}`, facts: f };
  if (f.inDefault) return { bin: 'safe', reason: `clean and its content is already in ${f.defaultRef} (squash-merged)`, facts: f };
  if (f.patchesUpstream) return { bin: 'safe', reason: `clean and every commit's patch is on ${f.remote}/${f.branch} (rebased)`, facts: f };
  if (f.pr === 'MERGED' || f.pr === 'CLOSED') return { bin: 'safe', reason: `clean and the PR whose head is HEAD is ${f.pr.toLowerCase()}`, facts: f };
  return { bin: 'backup', kind: 'bundle', reason: `${f.ahead ?? '?'} commit(s) on no remote`, facts: f };
}

function inventory(o) {
  const dispatches = listDispatches(o);
  const orcaWts = listOrcaWorktrees();
  const cwdTop = git(process.cwd(), 'rev-parse', '--show-toplevel');
  const keep = [...o.keep, ...(cwdTop ? [real(cwdTop)] : [])];
  const byPath = new Map();
  for (const w of orcaWts) w.path = real(w.path);
  for (const w of orcaWts) byPath.set(w.path, { path: w.path, orcaId: w.id, parentId: w.parentWorktreeId ?? null, isMain: Boolean(w.isMainWorktree), branch: w.branch?.replace('refs/heads/', '') ?? '' });
  const mains = new Set(orcaWts.filter((w) => w.isMainWorktree).map((w) => w.path));
  for (const w of orcaWts) {
    const common = existsSync(w.path) ? git(w.path, 'rev-parse', '--path-format=absolute', '--git-common-dir') : null;
    if (common && basename(common) === '.git') mains.add(real(dirname(common)));
  }
  for (const m of mains) {
    for (const g of gitWorktrees(m).map((x) => ({ ...x, path: real(x.path) }))) if (!byPath.has(g.path)) byPath.set(g.path, { path: g.path, orcaId: null, parentId: null, isMain: g.path === m, branch: g.branch, repo: m });
  }
  for (const w of byPath.values()) w.repo ??= mains.has(w.path) ? w.path : [...mains].find((m) => real(git(w.path, 'rev-parse', '--path-format=absolute', '--git-common-dir')) === join(m, '.git')) ?? null;
  const runPaths = new Set(dispatches.map((d) => d.path).filter(Boolean));
  const byId = new Map([...byPath.values()].filter((w) => w.orcaId).map((w) => [w.orcaId, w]));
  const inRun = (wt) => {
    for (let w = wt, hops = 0; w && hops < 50; w = byId.get(w.parentId), hops++) {
      if (runPaths.has(w.path) || o.include.includes(w.path) || (w !== wt && keep.includes(w.path))) return true;
    }
    return false;
  };
  return { dispatches, worktrees: [...byPath.values()], keep, inRun, mains: [...mains] };
}

function cacheOnly(dir) {
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (e.name === '.git') return false;
        if (!CACHE_DIRS.has(e.name)) stack.push(join(d, e.name));
      } else if (!CACHE_FILES.has(e.name)) return false;
    }
  }
  return true;
}

function leftoverFolders(inv) {
  const roots = new Set(inv.worktrees.filter((w) => w.orcaId && !w.isMain).map((w) => dirname(w.path)));
  const known = new Set(inv.worktrees.map((w) => w.path));
  const out = [];
  for (const root of roots) {
    if (!existsSync(root) || inv.mains.includes(root)) continue;
    for (const e of readdirSync(root, { withFileTypes: true })) {
      const p = join(root, e.name);
      if (!e.isDirectory() || known.has(p)) continue;
      out.push(cacheOnly(p) ? { path: p, bin: 'safe', reason: 'holds only caches' } : { path: p, bin: 'leave', reason: 'holds files that are not caches' });
    }
  }
  return out;
}

export function oldBackups(root, now = Date.now(), days = 30) {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && now - Date.parse(d) > days * 86400000)
    .map((d) => join(root, d));
}

const slug = (wt) => `${basename(wt.repo || dirname(wt.path))}-${basename(wt.path)}-${createHash('sha1').update(wt.path).digest('hex').slice(0, 6)}`.replace(/[^\w.-]+/g, '_');

function backupPath(wt, kind, o) {
  const dir = kind === 'diff' && o.notes ? o.notes : join(o.backupRoot, today());
  const ext = kind === 'diff' ? 'diff' : 'bundle';
  let p = join(dir, `${slug(wt)}.${ext}`);
  for (let n = 2; existsSync(p); n++) p = join(dir, `${slug(wt)}-${n}.${ext}`);
  return p;
}

function writeVerifiedDiff(path, file) {
  const { diff } = snapshot(path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, diff + '\n');
  const idx = join(mkdtempSync(join(tmpdir(), 'unwind-check-')), 'index');
  try {
    gitEnv(path, { GIT_INDEX_FILE: idx }, 'read-tree', 'HEAD');
    gitEnv(path, { GIT_INDEX_FILE: idx }, 'apply', '--cached', '--check', file);
  } finally {
    rmSync(dirname(idx), { recursive: true, force: true });
  }
}
const today = () => new Date().toISOString().slice(0, 10);

function snapshot(path) {
  const idx = join(mkdtempSync(join(tmpdir(), 'unwind-idx-')), 'index');
  const env = { GIT_INDEX_FILE: idx };
  try {
    gitEnv(path, env, 'read-tree', 'HEAD');
    gitEnv(path, env, 'add', '-A');
    const tree = gitEnv(path, env, 'write-tree');
    const diff = gitEnv(path, env, 'diff', '--cached', '--binary', 'HEAD');
    const commit = gitEnv(path, { GIT_AUTHOR_NAME: 'unwind', GIT_AUTHOR_EMAIL: 'unwind@localhost', GIT_COMMITTER_NAME: 'unwind', GIT_COMMITTER_EMAIL: 'unwind@localhost' }, 'commit-tree', tree, '-p', 'HEAD', '-m', 'unwind snapshot of uncommitted work');
    return { commit, diff };
  } finally {
    rmSync(dirname(idx), { recursive: true, force: true });
  }
}

export function makeBundle(wt, file) {
  const f = gitFacts(wt.path);
  const saved = f.dirty ? snapshot(wt.path).commit : f.head;
  const ref = `refs/unwind/${slug(wt)}`;
  gitEnv(wt.path, {}, 'update-ref', ref, saved);
  try {
    mkdirSync(dirname(file), { recursive: true });
    gitEnv(wt.path, {}, 'bundle', 'create', file, ref, '--not', '--remotes');
    gitEnv(wt.path, {}, 'bundle', 'verify', '-q', file);
  } finally {
    git(wt.path, 'update-ref', '-d', ref);
  }
  return { file, ref, saved };
}

export function restoreBundle(repo, bundle) {
  const tmp = mkdtempSync(join(tmpdir(), 'unwind-restore-'));
  try {
    gitEnv(tmp, {}, 'clone', '-q', '--shared', '--no-checkout', repo, 'r');
    const clone = join(tmp, 'r');
    gitEnv(clone, {}, 'fetch', '-q', bundle.file, `${bundle.ref}:refs/restored`);
    const restored = gitEnv(clone, {}, 'rev-parse', 'refs/restored');
    return { restored, matches: restored === bundle.saved };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function sortAll(o) {
  const inv = inventory(o);
  if (o.fetch) for (const m of inv.mains) git(m, 'fetch', '--prune', '--all', '-q');
  const memo = new Map();
  const ctx = { ...inv, facts: (p) => memo.get(p) ?? memo.set(p, gitFacts(p)).get(p) };
  const worktrees = inv.worktrees.map((wt) => {
    const c = classify(wt, ctx);
    const row = { path: wt.path, branch: wt.branch, managedBy: wt.orcaId ? 'orca' : 'git', repo: wt.repo, ...c };
    if (c.bin === 'backup') row.backupPath = backupPath(wt, c.kind, o);
    return row;
  });
  return { inv, worktrees, folders: leftoverFolders(inv) };
}

function reportOf(verb, o, extra) {
  return { verb, applied: o.apply, host: hostname(), date: today(), ...extra };
}

function cmdSort(o) {
  const { worktrees, folders } = sortAll(o);
  return reportOf('sort', { ...o, apply: false }, { worktrees, folders });
}

function cmdRemove(o) {
  const before = freeBytes();
  const { inv, worktrees, folders } = sortAll(o);
  const done = { removed: [], backedUp: [], leftAlone: [], failed: [], foldersDeleted: [], serversStopped: [] };
  for (const w of worktrees) if (w.bin === 'leave') done.leftAlone.push({ path: w.path, reason: w.reason });
  for (const f of folders) if (f.bin === 'leave') done.leftAlone.push({ path: f.path, reason: f.reason });
  if (!o.apply) return reportOf('remove', o, { freeBytesBefore: before, plan: { worktrees, folders }, backupsPastRetention: oldBackups(o.backupRoot), ...done });
  for (const w of worktrees.filter((x) => x.bin !== 'leave')) {
    const wt = inv.worktrees.find((x) => x.path === w.path);
    const fresh = listDispatches(o);
    const now = classify(wt, { ...inv, dispatches: fresh, facts: gitFacts });
    if (now.bin === 'leave' || (now.bin === 'backup' && w.bin === 'safe')) {
      done.leftAlone.push({ path: w.path, reason: `rechecked before removal: ${now.reason}` });
      continue;
    }
    try {
      if (existsSync(w.path)) done.serversStopped.push(...stopServers(w.path).map((r) => ({ path: w.path, port: r.port, pid: r.pid })));
      if (existsSync(w.path) && now.bin === 'backup') {
        const file = backupPath(wt, now.kind, o);
        if (now.kind === 'diff') writeVerifiedDiff(w.path, file);
        else {
          const b = makeBundle(wt, file);
          const proof = restoreBundle(wt.repo || w.path, b);
          if (!proof.matches) throw new Error(`bundle restored ${proof.restored}, expected ${b.saved}`);
        }
        done.backedUp.push({ path: w.path, backup: file });
        gitEnv(w.path, {}, 'reset', '-q', '--hard');
        gitEnv(w.path, {}, 'clean', '-qfd');
      }
      if (wt.orcaId) {
        const r = orca(['worktree', 'rm', '--worktree', `id:${wt.orcaId}`]);
        if (!r.ok) throw new Error(`orca worktree rm: ${r.error?.code} ${r.error?.message}`);
      } else if (existsSync(w.path)) {
        const r = sh('git', ['-C', wt.repo, 'worktree', 'remove', w.path]);
        if (!r.ok) throw new Error(`git worktree remove: ${r.err}`);
      }
      done.removed.push({ path: w.path, reason: w.reason });
    } catch (e) {
      done.failed.push({ path: w.path, error: e.message });
    }
  }
  for (const m of inv.mains) git(m, 'worktree', 'prune');
  for (const f of folders.filter((x) => x.bin === 'safe')) {
    if (!cacheOnly(f.path)) {
      done.leftAlone.push({ path: f.path, reason: 'rechecked: gained files that are not caches' });
      continue;
    }
    rmSync(f.path, { recursive: true, force: true });
    done.foldersDeleted.push(f.path);
  }
  return reportOf('remove', o, { freeBytesBefore: before, freeBytesAfter: freeBytes(), backupsPastRetention: oldBackups(o.backupRoot), ...done });
}

function cmdProveBundles(o) {
  const { inv, worktrees } = sortAll(o);
  const tmp = mkdtempSync(join(tmpdir(), 'unwind-prove-'));
  const proofs = [];
  try {
    for (const w of worktrees.filter((x) => x.bin === 'backup' && existsSync(x.path))) {
      const wt = inv.worktrees.find((x) => x.path === w.path);
      try {
        const b = makeBundle(wt, join(tmp, `${slug(wt)}.bundle`));
        proofs.push({ path: w.path, saved: b.saved, ...restoreBundle(wt.repo || w.path, b) });
      } catch (e) {
        proofs.push({ path: w.path, matches: false, error: e.message });
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return reportOf('prove-bundles', { ...o, apply: false }, { proofs });
}

function cmdSettle(o) {
  const all = listDispatches(o);
  const idle = all.filter((d) => !isSettled(d) && ['idle', 'waiting'].includes(d.activity) && (!d.host || d.host === 'local'));
  const out = { stopped: [], released: [], failed: [], stillUnreleased: [], notHere: [], unsettled: all.filter((d) => !isSettled(d) && !idle.includes(d)).map((d) => ({ id: d.id, state: d.state, activity: d.activity, liveness: d.liveness })) };
  for (const d of idle) {
    if (!o.apply) out.stopped.push({ id: d.id, planned: true });
    else {
      const r = orca(['orchestration', 'worker-stop', '--dispatch', d.id]);
      (r.ok ? out.stopped : out.failed).push(r.ok ? { id: d.id } : { id: d.id, error: r.error });
    }
  }
  const after = o.apply ? listDispatches(o) : all;
  for (const d of after.filter((x) => isSettled(x) && x.terminalState !== 'released')) {
    if (d.host && d.host !== 'local') {
      out.notHere.push({ id: d.id, host: d.host, reason: 'placed on another environment; release it there' });
      continue;
    }
    if (!o.apply) {
      out.released.push({ id: d.id, planned: true });
      continue;
    }
    const r = orca(['orchestration', 'worker-release', '--dispatch', d.id]);
    (r.ok ? out.released : out.failed).push(r.ok ? { id: d.id, state: r.result?.state ?? null } : { id: d.id, error: r.error });
  }
  if (o.apply) out.stillUnreleased = listDispatches(o).filter((d) => d.terminalState !== 'released' && (!d.host || d.host === 'local')).map((d) => ({ id: d.id, state: d.state, terminalState: d.terminalState }));
  return reportOf('settle', o, out);
}

function cmdMail(o) {
  const all = listDispatches(o);
  const primaries = all.filter((d) => !isSettled(d) && !d.parentTaskId);
  const out = { mailed: [], failed: [], settled: [], waiting: [] };
  for (const d of primaries) {
    if (!o.apply) {
      out.mailed.push({ id: d.id, planned: true, subject: 'Wrap up: the run is winding down', body: WRAP_UP });
      continue;
    }
    const r = orca(['orchestration', 'send', '--to', `dispatch:${d.id}`, '--type', 'question', '--subject', 'Wrap up: the run is winding down', '--body', WRAP_UP]);
    (r.ok ? out.mailed : out.failed).push(r.ok ? { id: d.id } : { id: d.id, error: r.error });
  }
  if (!o.apply) return reportOf('mail', o, out);
  const ids = new Set(out.mailed.map((m) => m.id));
  const deadline = Date.now() + o.waitMinutes * 60000;
  let pending = [...ids];
  while (pending.length && Date.now() < deadline) {
    sh('sleep', ['30']);
    const now = new Map(listDispatches(o).map((d) => [d.id, d]));
    pending = pending.filter((id) => now.get(id) && !isSettled(now.get(id)));
  }
  out.settled = [...ids].filter((id) => !pending.includes(id));
  out.waiting = pending.map((id) => ({ id, reason: `no worker_done within ${o.waitMinutes} minutes; left alone` }));
  return reportOf('mail', o, out);
}

const VERBS = { mail: cmdMail, settle: cmdSettle, sort: cmdSort, remove: cmdRemove, 'prove-bundles': cmdProveBundles };

if (process.argv[1] && real(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  if (!VERBS[argv[0]] || argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    process.exit(VERBS[argv[0]] || argv[0] === '-h' || argv[0] === '--help' ? 0 : 2);
  }
  try {
    const o = parseArgs(argv);
    process.stdout.write(JSON.stringify(VERBS[o.verb](o), null, 2) + '\n');
  } catch (e) {
    console.error(`unwind: ${e.message}`);
    process.exit(1);
  }
}

