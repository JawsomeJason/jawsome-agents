import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

export const LEASES_PATH = process.env.ORCA_MODE_PORTS || join(homedir(), '.config', 'orca-mode', 'ports.json');

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

export function portSettings(config) {
  const range = config.ports?.range ?? [6100, 6199];
  const watch = config.ports?.watch ?? [6000, 6199];
  const ok = (r) => Array.isArray(r) && r.length === 2 && r.every(Number.isInteger) && r[0] <= r[1];
  if (!ok(range) || !ok(watch)) throw new Error('ports.range and ports.watch in the model table must each be [low, high] integers with low <= high.');
  return {
    range,
    watch: [Math.min(watch[0], range[0]), Math.max(watch[1], range[1])],
    commands: config.ports?.commands ?? ['node'],
  };
}

function lsof(args) {
  const r = spawnSync('lsof', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new Error('lsof is required to read listening ports and was not found on this machine.');
  return r.stdout;
}

function procCwd(pid) {
  try {
    return readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, '');
  } catch {
    return null;
  }
}

export function listeners() {
  const rows = [];
  let pid = null;
  let command = '';
  for (const line of lsof(['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn']).split('\n')) {
    const value = line.slice(1);
    if (line[0] === 'p') pid = Number(value);
    else if (line[0] === 'c') command = value;
    else if (line[0] === 'n' && pid) {
      const port = Number(value.slice(value.lastIndexOf(':') + 1));
      if (port && !rows.some((r) => r.pid === pid && r.port === port)) rows.push({ pid, port, command, cwd: null });
    }
  }
  const pids = [...new Set(rows.map((r) => r.pid))];
  if (!pids.length) return rows;
  const cwds = new Map();
  let at = null;
  for (const line of lsof(['-nP', '-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn']).split('\n')) {
    if (line[0] === 'p') at = Number(line.slice(1));
    else if (line[0] === 'n' && at) cwds.set(at, line.slice(1).replace(/ \(deleted\)$/, ''));
  }
  for (const r of rows) r.cwd = procCwd(r.pid) ?? cwds.get(r.pid) ?? null;
  return rows;
}

export function worktreeRoot(dir) {
  for (let d = resolve(dir); existsSync(d); d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return real(d);
    if (dirname(d) === d) break;
  }
  return null;
}

const inside = (cwd, root) => cwd === root || cwd.startsWith(root + sep);
const belongsTo = (cwd, root) => {
  const owner = worktreeRoot(cwd);
  return owner ? owner === root : inside(cwd, root);
};
const rootsOf = (paths) => paths.map((p) => worktreeRoot(p) ?? real(p));

function withLock(fn) {
  const lock = `${LEASES_PATH}.lock`;
  mkdirSync(dirname(LEASES_PATH), { recursive: true });
  for (const end = Date.now() + 15000; ; sleep(50)) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - statSync(lock, { throwIfNoEntry: false })?.mtimeMs > 10000) rmSync(lock, { recursive: true, force: true });
      if (Date.now() > end) throw new Error(`The port lease lock ${lock} is held. Remove that folder if no orca-mode command is running.`);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function readLeases() {
  try {
    return JSON.parse(readFileSync(LEASES_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function writeLeases(leases) {
  const tmp = `${LEASES_PATH}.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(leases, null, 2)}\n`);
  renameSync(tmp, LEASES_PATH);
}

const withoutGone = (leases) => Object.fromEntries(Object.entries(leases).filter(([path]) => existsSync(join(path, '.git'))));

export function leasePort(path, config) {
  const root = worktreeRoot(path);
  if (!root) throw new Error(`${path} is not inside a git worktree. Pass the worktree's path.`);
  const { range } = portSettings(config);
  return withLock(() => {
    const leases = withoutGone(readLeases());
    const live = listeners();
    const foreign = (port) => live.some((l) => l.port === port && !(l.cwd && belongsTo(l.cwd, root)));
    const mine = leases[root]?.port;
    if (mine && !foreign(mine)) {
      writeLeases(leases);
      return { port: mine, path: root, reused: true };
    }
    delete leases[root];
    const taken = new Set(Object.values(leases).map((l) => l.port));
    for (let port = range[0]; port <= range[1]; port++) {
      if (taken.has(port) || live.some((l) => l.port === port)) continue;
      leases[root] = { port, at: new Date().toISOString() };
      writeLeases(leases);
      return { port, path: root, reused: false };
    }
    writeLeases(leases);
    throw new Error(
      `No free port in ${range[0]}-${range[1]}. Stop servers with \`orca-mode.mjs release <worktree path>\`, clear orphans with \`orca-mode.mjs sweep --fix\`, or widen ports.range in the model table.`,
    );
  });
}

function ancestors() {
  const chain = new Set([process.pid]);
  for (let pid = process.ppid; pid > 1 && !chain.has(pid); ) {
    chain.add(pid);
    pid = Number(spawnSync('ps', ['-p', String(pid), '-o', 'ppid='], { encoding: 'utf8' }).stdout.trim()) || 0;
  }
  return chain;
}

// The agent that runs this listens on sockets of its own inside the worktree; stopping it kills the caller.
function notMine(rows) {
  const chain = ancestors();
  return rows.filter((r) => !chain.has(r.pid));
}

function stop(rows) {
  const pids = [...new Set(notMine(rows).map((r) => r.pid))];
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  for (const end = Date.now() + 3000; Date.now() < end && pids.some(alive); sleep(100));
  for (const pid of pids.filter(alive)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  return rows.filter((r) => pids.includes(r.pid));
}

// Only ports in ports.watch count as dev servers; agents and their tools listen on other ports in the same worktree.
export function runningIn(paths, config) {
  const roots = rootsOf(paths);
  const { watch } = portSettings(config);
  return notMine(listeners()).filter((l) => l.port >= watch[0] && l.port <= watch[1] && l.cwd && roots.some((r) => belongsTo(l.cwd, r)));
}

export function releaseWorktrees(paths, config) {
  const roots = rootsOf(paths);
  const stopped = stop(runningIn(paths, config));
  const freed = !existsSync(LEASES_PATH)
    ? []
    : withLock(() => {
        const leases = readLeases();
        const out = roots.filter((r) => leases[r]).map((r) => ({ path: r, port: leases[r].port }));
        for (const f of out) delete leases[f.path];
        writeLeases(withoutGone(leases));
        return out;
      });
  return { stopped, freed };
}

function isCommand(row, commands) {
  if (commands.includes(row.command)) return true;
  const args = spawnSync('ps', ['-p', String(row.pid), '-o', 'args='], { encoding: 'utf8' }).stdout.trim();
  return commands.includes(basename(args.split(' ')[0]));
}

export function findOrphans(config) {
  const { watch, commands } = portSettings(config);
  return listeners().filter((l) => l.port >= watch[0] && l.port <= watch[1] && l.cwd && !existsSync(l.cwd) && isCommand(l, commands));
}

export function sweepOrphans(config, fix) {
  const orphans = findOrphans(config);
  const stopped = fix ? stop(orphans) : [];
  if (fix && existsSync(LEASES_PATH)) withLock(() => writeLeases(withoutGone(readLeases())));
  return { orphans, stopped };
}
