---
name: orca-unwind
description: Winds an Orca orchestration run down to the coordinator session alone, on every Orca environment the run used, without losing work. It asks live workers to wrap up, stops idle workers, releases settled dispatches, sorts every worktree into safe, back up first or leave alone, bundles unpushed work, removes the rest through Orca, and reports free disk before and after. Use when asked to unwind the workers, wind it down, get down to just this session, clean up the orchestration run, tear down the workers and their worktrees, or finish a run before babysitting its PRs alone. Reach for it even when the ask names only workers, only worktrees or only one machine, since each step depends on the one before it.
compatibility: Requires Orca and its CLI, git 2.38 or later, lsof, the orca-mode skill beside it, and Node.js 20 or later on every environment it runs on. A signed-in forge CLI is optional; without it, PR state is not checked and the git checks decide alone.
---

# Orca unwind

A run winds down in a fixed order: workers finish, dispatches settle, worktrees are sorted, unpushed work is saved, and only then does anything get removed. Removing out of order loses work. A helper's worktree removed while the helper ran left it reported `lost`. [Why each rule exists](references/rules.md).

Invoke the `orchestration` skill before any step that touches workers or dispatches, the `orca-cli` skill before any step that touches worktrees or environments, and `clean:clean` for git's rules on which branches and worktrees are safe to delete. Take their commands from them, not from memory, because Orca's CLI changes between releases.

Every verb of `scripts/unwind.mjs` is a dry run unless it gets `--apply`. Each verb reads Orca's and git's state afresh, and a rerun never overwrites a backup, so a rerun after a crash picks up where the last run stopped. Pass `--run <run id>` to every verb when the terminal is not bound to the run, because an unbound terminal sees every run's dispatches. [Output shape](references/schemas/unwind.schema.json).

1. List the environments: this machine, plus each paired server that `orca-cli` lists as saved. Name no machine yourself; take every name from that list. Git and the filesystem are local, so steps 3 to 7 run on each environment through an Orca terminal opened there, as `orca-cli` describes.
2. Wrap-up mail, on the coordinator's machine: run `node scripts/unwind.mjs mail`, read who it would ask, then run it with `--apply`. It mails each live primary worker at its dispatch, never at a terminal, and waits 30 minutes for `worker_done`. `--wait-minutes` changes the wait. Leave a worker that does not answer alone and name it in the report. Do not stop it.
3. Settle, on each environment: run `settle`, then `settle --apply`. It stops workers Orca reports as idle or waiting, then releases every settled dispatch. Workers under `unsettled` are neither stopped nor released. Stop one through `orchestration` only after you check that it is idle. A dispatch placed on another environment shows under `notHere`, and it is released on that environment's own pass. Report anything left in `stillUnreleased`.
4. Sort, on each environment: run `sort`. It fetches each repo first, so remote branches are current. Read every `leave` reason. `owned by live dispatch` and `helper ... is still live` mean step 2 or 3 is not finished there, so go back instead of forcing it.
5. Prove the backups: run `prove-bundles`. Every proof must show `matches: true` before any removal. A failed proof means that work stays until it is saved by hand.
6. Remove: run `remove` to see the plan, then `remove --apply`. Pass `--notes <run notes folder>` so a trial-migration diff lands with the run's notes. It rechecks each worktree just before removing it and leaves it if anything changed. Before each removal it stops the servers that listen in that worktree, through `orca-mode`'s `release`, and lists them under `serversStopped`. [Why](references/rules.md#servers).
7. Sweep, on each environment: run `node <orca-mode folder>/scripts/orca-mode.mjs sweep`, then `sweep --fix`. It stops dev servers whose worktree is already gone, which `remove` cannot reach. Report each one it stopped.
8. Report, per environment: what was removed, what was backed up and where, what was left alone and why, the servers stopped, `backupsPastRetention`, and free disk before and after.

## Rules

- The coordinator's own worktree, the worktree holding the shell's working directory, and every `--keep` path are never touched. [Why](references/rules.md#keep).
- Only worktrees a run dispatch used, their descendants in Orca, and `--include` paths are in scope. [Why](references/rules.md#scope).
- Orca-managed worktrees go through `orca worktree rm`, never `--force`; plain `git worktree remove` is only for worktrees Orca does not list. [Why](references/rules.md#remove).
- Leftover folders are deleted only when they sit beside Orca's worktrees and hold nothing but caches. [Why](references/rules.md#folders).
- Bundles go under `~/backups/<date>/` on the environment that held the work. Keep them 30 days. The script lists older ones under `backupsPastRetention` and never deletes them. [Why](references/rules.md#backups).
- A release error, a `lost` worker or a dispatch that stays unreleased has a known cause. [Errors the record hit](references/findings.md).
