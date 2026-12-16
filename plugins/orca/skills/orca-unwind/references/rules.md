# Why each rule exists

## Order

Workers finish before dispatches settle, dispatches settle before worktrees are sorted, and work is saved before anything is removed. Each step reads the state the step before it leaves. A worktree removed while its helper still ran left the helper reported `lost`, and Orca could no longer tell whether that agent had stopped.

## Keep

The coordinator runs the wind-down from its own worktree, so removing it would stop the session doing the work. The script keeps the worktree that holds the shell's working directory, and `--keep` adds others, such as a worktree a person still uses.

## Scope

A machine holds worktrees from other runs and from people. Only worktrees a dispatch of this run used are in scope, plus Orca worktrees whose parent chain reaches one of those or the coordinator's, such as todo cards made under the coordinator. `--include` adds a worktree a worker made by hand, which no dispatch record names. Anything else is left alone as `not created by this run`.

## Sort

A clean worktree is safe when git can prove its work exists elsewhere. Each test covers a case the plain "HEAD is on a remote" test misses:

- **Same tree as its remote branch.** The remote branch has the same content under a different history, such as commits squashed on the same base.
- **No commits beyond the default branch.** Nothing was ever committed.
- **Content already in the default branch.** Merging HEAD into the default branch changes nothing. A squash merge leaves exactly that state.
- **Every commit's patch is on its remote branch.** The branch was rebased elsewhere and force-pushed, so its commits have new IDs.
- **Its PR is merged or closed.** Checked only when a forge CLI is signed in on that environment.

A dirty worktree is never safe, because uncommitted edits exist nowhere else. Files that `.gitignore` covers are treated as caches and are not backed up. A dirty worktree with no commits of its own is a trial, so its diff is saved as a patch. Any other unsaved work goes to a bundle.

## Backups

A bundle holds every commit no remote has, plus a snapshot commit of uncommitted and untracked files. The snapshot is built in a temporary index, so the worktree and its real index are not touched until the bundle is verified and restored once. Bundles stay on the environment that held the work, because copying them between machines needs credentials the run may not have. Each backup gets its own file name, and a backup that already exists is never overwritten. A rerun after a failed removal writes a second file beside the first. Thirty days covers a missed review cycle, and old bundles are only listed, since deleting a backup is the one step no rerun can undo.

## Remove

`orca worktree rm` stops the terminals and agent sessions in the worktree before it removes it. It does not refuse because a session runs, so the script's own check for a live dispatch or helper is the guard against removing live work. Without `--force`, Orca proves those sessions stopped and refuses a dirty tree. With `--force`, it skips that proof and discards uncommitted files. A worktree Orca does not list goes through `git worktree remove`, which also refuses a dirty tree. Each removal reruns the sort for that worktree first, because a worker may have written to it since the plan.

## Folders

After worktrees go, their folders can remain holding only browser profiles, build caches and `node_modules`. A folder is deleted only when every file in it sits under a cache directory, and only when it sits beside Orca's worktrees. A folder anywhere else may belong to something Orca never knew about.

## Servers

`orca worktree rm` stops the terminals in a worktree but not a dev server that a worker started as a background job. That server keeps its port and its memory after the worktree is gone. `remove --apply` runs `orca-mode`'s `release` on each worktree just before it removes it, and refuses the removal when `release` fails, because a removal that leaves a server behind is the leak. The `sweep` step catches servers left by removals that did not go through this skill. It stops only node processes on the watched port range whose working directory no longer exists.
