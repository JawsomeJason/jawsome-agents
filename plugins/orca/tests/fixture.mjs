// Builds the replay fixture: one scratch repo with a worktree for each case the unwind record hit.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FAKE_ORCA = fileURLToPath(new URL('./fake-orca.mjs', import.meta.url));

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { env: ENV, encoding: 'utf8' }).trim();
const put = (dir, name, text) => writeFileSync(join(dir, name), text);
const commit = (dir, name, text, msg) => {
  put(dir, name, text);
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', msg);
};

const worker = (id, task, path, o = {}) => ({
  dispatchId: id,
  taskId: task,
  workerState: o.state ?? 'succeeded',
  terminalState: o.terminal ?? 'reclaimable',
  projection: {
    parent: o.parent ? { taskId: o.parent } : null,
    host: { kind: 'local' },
    workspace: { id: `repo::${path}` },
    stage: { activity: o.activity ?? 'unknown' },
    liveness: { verdict: o.liveness ?? 'exited' },
  },
});

export function buildFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'unwind-fixture-')));
  const origin = join(root, 'origin.git');
  const main = join(root, 'repo');
  const ws = join(root, 'workspaces', 'repo');
  const other = join(root, 'other');
  mkdirSync(ws, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: ENV });
  execFileSync('git', ['clone', '-q', origin, main], { env: ENV, stdio: 'ignore' });
  commit(main, 'base.txt', 'base\n', 'base');
  g(main, 'push', '-q', 'origin', 'main');
  g(main, 'remote', 'set-head', 'origin', 'main');
  execFileSync('git', ['clone', '-q', origin, other], { env: ENV, stdio: 'ignore' });

  const wt = (name, branch, from = 'origin/main') => {
    const p = join(ws, name);
    g(main, 'worktree', 'add', '-q', '-b', branch, p, from);
    return p;
  };

  // rebased: pushed, then rebased onto a newer main elsewhere and force-pushed; the worktree keeps the old HEAD.
  const rebased = wt('rebased', 'feat/rebased');
  commit(rebased, 'r.txt', 'r1\n', 'r1');
  commit(rebased, 'r2.txt', 'r2\n', 'r2');
  g(rebased, 'push', '-q', '-u', 'origin', 'feat/rebased');
  // same-tree: pushed, then its two commits squashed into one on the same base and force-pushed.
  const sameTree = wt('same-tree', 'feat/same-tree');
  commit(sameTree, 's.txt', 's1\n', 's1');
  commit(sameTree, 's2.txt', 's2\n', 's2');
  g(sameTree, 'push', '-q', '-u', 'origin', 'feat/same-tree');
  g(other, 'fetch', '-q');
  g(other, 'checkout', '-q', '-b', 'feat/same-tree', 'origin/feat/same-tree');
  g(other, 'reset', '-q', '--soft', 'origin/main');
  g(other, 'commit', '-qm', 's squashed');
  g(other, 'push', '-q', '-f', 'origin', 'feat/same-tree');
  // squash-merged: never pushed as a branch; its content lands on main as one squash commit.
  const squashed = wt('squashed', 'feat/squashed');
  commit(squashed, 'q.txt', 'q1\n', 'q1');
  commit(squashed, 'q2.txt', 'q2\n', 'q2');
  g(other, 'checkout', '-q', 'main');
  g(other, 'pull', '-q');
  put(other, 'q.txt', 'q1\n');
  put(other, 'q2.txt', 'q2\n');
  g(other, 'add', '-A');
  g(other, 'commit', '-qm', 'feat: squashed (#1)');
  g(other, 'push', '-q', 'origin', 'main');
  g(other, 'checkout', '-q', '-b', 'feat/rebased', 'origin/feat/rebased');
  g(other, 'fetch', '-q');
  g(other, 'rebase', '-q', 'origin/main');
  g(other, 'push', '-q', '-f', 'origin', 'feat/rebased');
  // trial: a local-only migration trial, dirty, with no commits of its own.
  const trial = wt('trial', 'chore/trial');
  put(trial, 'base.txt', 'base migrated\n');
  put(trial, 'new-file.txt', 'added by the trial\n');
  // unpushed: clean, with a commit no remote has.
  const unpushed = wt('unpushed', 'feat/unpushed');
  commit(unpushed, 'u.txt', 'u1\n', 'u1');
  // helper-held: its owner finished, but a helper still works in it.
  const held = wt('helper-held', 'feat/held');
  commit(held, 'h.txt', 'h1\n', 'h1');
  g(held, 'push', '-q', '-u', 'origin', 'feat/held');
  const helperOwn = wt('helper-own', 'feat/helper-own');
  // not in the run: Orca lists it, no dispatch of the run used it.
  const foreign = wt('foreign', 'feat/foreign');
  // the coordinator's own worktree.
  const coordinator = wt('coordinator', 'coordinator');
  // a dispatch's ad-hoc worktree that Orca does not manage.
  const plain = join(root, 'plain-wt');
  g(main, 'worktree', 'add', '-q', '-b', 'feat/plain', plain, 'origin/main');
  // a queued todo card made under the coordinator's worktree.
  const card = wt('todo-card', 'todo-card');
  g(main, 'fetch', '-q', '--prune');

  const caches = join(ws, 'old-caches');
  mkdirSync(join(caches, 'node_modules', '.cache', 'browser'), { recursive: true });
  put(join(caches, 'node_modules', '.cache', 'browser'), 'Local State', '{}');
  put(caches, '.DS_Store', '');
  const notCaches = join(ws, 'old-notes');
  mkdirSync(join(notCaches, 'node_modules'), { recursive: true });
  put(notCaches, 'notes.md', 'keep me\n');

  const orcaWt = (id, path, o = {}) => ({ id, path, branch: o.branch ?? '', isMainWorktree: Boolean(o.main), parentWorktreeId: o.parent ?? null, repo: main });
  const state = {
    worktrees: [
      orcaWt('w-main', main, { main: true, branch: 'refs/heads/main' }),
      orcaWt('w-rebased', rebased),
      orcaWt('w-same', sameTree),
      orcaWt('w-squashed', squashed),
      orcaWt('w-trial', trial),
      orcaWt('w-unpushed', unpushed),
      orcaWt('w-held', held),
      orcaWt('w-helper-own', helperOwn),
      orcaWt('w-foreign', foreign),
      orcaWt('w-coord', coordinator),
      orcaWt('w-card', card, { parent: 'w-coord' }),
    ],
    workers: [
      worker('d-rebased', 't-rebased', rebased),
      worker('d-same', 't-same', sameTree),
      worker('d-squashed', 't-squashed', squashed),
      worker('d-trial', 't-trial', trial),
      worker('d-unpushed', 't-unpushed', unpushed, { terminal: 'released' }),
      worker('d-held', 't-held', held),
      worker('d-helper', 't-helper', helperOwn, { parent: 't-held', state: 'ready', activity: 'working', liveness: 'live', terminal: 'active' }),
      worker('d-plain', 't-plain', plain),
      worker('d-idle', 't-idle', coordinator, { state: 'ready', activity: 'idle', liveness: 'live', terminal: 'active' }),
    ],
  };
  const stateFile = join(root, 'orca-state.json');
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
  chmodSync(FAKE_ORCA, 0o755);
  return { root, main, ws, stateFile, notes: join(root, 'notes'), backups: join(root, 'backups'), paths: { rebased, sameTree, squashed, trial, unpushed, held, helperOwn, foreign, coordinator, plain, card, caches, notCaches }, env: { ...ENV, ORCA_CLI_COMMAND: FAKE_ORCA, FAKE_ORCA_STATE: stateFile } };
}
