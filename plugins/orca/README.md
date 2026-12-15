# orca

`orca-unwind` winds an Orca orchestration run down to the coordinator session alone, on every Orca environment the run used, without losing work.

Its script, `skills/orca-unwind/scripts/unwind.mjs`, does every step that needs no judgment. Each verb is a dry run until it gets `--apply`, and each reads Orca's and git's state afresh, so a rerun after a crash is safe:

- `mail` asks each live primary worker to wrap up and waits for its `worker_done`.
- `settle` stops idle workers and releases settled dispatches.
- `sort` puts every worktree into safe, back up first or leave alone.
- `prove-bundles` restores each bundle `remove` would make and compares it with the commit it saved.
- `remove` backs up, removes through Orca, prunes and deletes cache-only folders.

## Install

```sh
npx skills add JawsomeJason/jawsome-agents --skill orca-unwind
```

## Use

Ask to unwind the workers, wind the run down or get down to just this session. [Why each rule exists](skills/orca-unwind/references/rules.md), and [the errors it was built from](skills/orca-unwind/references/findings.md).

## Develop

```sh
node --test 'plugins/orca/tests/*.test.mjs'
```

`tests/fixture.mjs` builds a scratch repo with every case the record hit: a rebased branch, a branch squashed on the same base, a squash-merged branch, a dirty trial migration, unpushed commits, a worktree held by a live helper, a worktree from outside the run, a worktree Orca does not manage, a todo card and two leftover folders. `tests/fake-orca.mjs` answers the Orca CLI from a JSON state file, logs every call, and refuses `--force`.

`tests/evals/trigger-evals.json` holds the trigger evals: eight requests that must load the skill and eight near misses that must not. `tests/evals/evals.json` holds the task evals, each run against a fresh fixture with a fake `orca` first on `PATH`, so no run can reach the real Orca.
