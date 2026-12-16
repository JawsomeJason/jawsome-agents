import { spawnSync } from 'node:child_process';
import { connect, createServer } from 'node:net';

// node --test runs each test file in its own process at the same time, so each file gets its own port slice.
export const SLICES = { orcaMode: [47000, 47099], unwind: [47100, 47199] };

export const portsTable = (slice, range = slice) => ({ ports: { range, watch: slice } });

export const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const listening = (port) =>
  new Promise((ok) =>
    connect(port, '127.0.0.1')
      .on('connect', function () {
        this.destroy();
        ok(true);
      })
      .on('error', () => ok(false)),
  );

const canBind = (port) =>
  new Promise((ok) => {
    const probe = createServer();
    probe.on('error', () => ok(false));
    probe.listen(port, () => probe.close(() => ok(true)));
  });

export async function freeBlock([lo, hi], size = 1) {
  for (let base = lo; base + size - 1 <= hi; base++) {
    const bound = await Promise.all(Array.from({ length: size }, (_, i) => canBind(base + i)));
    if (bound.every(Boolean)) return base;
  }
  throw new Error(`no ${size} free ports in ${lo}-${hi}`);
}

export const freePortOutside = () =>
  new Promise((ok) => {
    const probe = createServer();
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => ok(port));
    });
  });

const started = new Set();

export async function serve(cwd, port) {
  const r = spawnSync('sh', ['-c', `node -e "require('http').createServer().listen(${port})" >/dev/null 2>&1 & echo $!`], { cwd, encoding: 'utf8' });
  const pid = Number(r.stdout);
  started.add(pid);
  for (let i = 0; i < 400; i++) {
    if (alive(pid) && (await listening(port))) return pid;
    await wait(50);
  }
  throw new Error(`server on ${port} did not start`);
}

export function stopServers() {
  for (const pid of started) if (alive(pid)) process.kill(pid);
  started.clear();
}

process.on('exit', stopServers);
