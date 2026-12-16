# orca

`orca-mode` is the front door for every session inside an Orca workspace. It finds the session's role and enforces the orchestration rules through `skills/orca-mode/scripts/orca-mode.mjs`:

- `start` places a primary worker on the first remote environment with headroom, else on this machine with no reading, nests it and checks its model pair and brief.
- `hook` runs before each shell command and refuses a `worker-start`, a `worker_done` or a `worktree rm` that breaks a rule, naming the fix.
- `nest` lists workers and helpers not nested under their parent, and `--apply` sets the parent through Orca.
- `doctor` shows, per environment, headroom, whether the repo is set up, which probes pass and which dev servers outlived their worktree. `doctor --fix` stops those servers.
- `port` leases a free dev-server port to a worktree and returns the same one on a rerun.
- `release` stops the servers that listen in a worktree and frees its lease, before the worktree goes.
- `sweep` lists, and with `--fix` stops, dev servers whose worktree is gone.

`scripts/audit.mjs` scores a session transcript's worker starts against the same rules. [What it found](skills/orca-mode/references/findings.md).

`orca-unwind` winds an Orca orchestration run down to the coordinator session alone, on every Orca environment the run used, without losing work.

Its script, `skills/orca-unwind/scripts/unwind.mjs`, does every step that needs no judgment. Each verb is a dry run until it gets `--apply`, and each reads Orca's and git's state afresh, so a rerun after a crash is safe:

- `mail` asks each live primary worker to wrap up and waits for its `worker_done`.
- `settle` stops idle workers and releases settled dispatches.
- `sort` puts every worktree into safe, back up first or leave alone.
- `prove-bundles` restores each bundle `remove` would make and compares it with the commit it saved.
- `remove` backs up, stops the servers in each worktree, removes through Orca, prunes and deletes cache-only folders.

## Install

```sh
npx skills add JawsomeJason/jawsome-agents --skill orca-mode
npx skills add JawsomeJason/jawsome-agents --skill orca-unwind
npx skills add JawsomeJason/jawsome-agents --skill orca-bot
npx skills add JawsomeJason/jawsome-agents --skill orca-models
```

Then register the start hook and point it at your model table, as [install](skills/orca-mode/references/install.md) shows.

## Use

`orca-mode` loads whenever a session runs in an Orca workspace, and whenever you ask to start a worker, offload work, orchestrate or spawn helpers. [Why each rule exists](skills/orca-mode/references/rules.md).

For `orca-unwind`, ask to unwind the workers, wind the run down or get down to just this session. [Why each rule exists](skills/orca-unwind/references/rules.md), and [the errors it was built from](skills/orca-unwind/references/findings.md).

`orca-bot` (`/orca-bot setup [name] [--dry-run]`) writes your standing rules into an Orca bot's memory, once per rule. The rules live in the JSON file `ORCA_BOT_RULES` names (default `~/.config/orca-bot/rules.json`), shaped by [its schema](skills/orca-bot/references/schemas/rules.schema.json). Keep that file out of any public repo.

`orca-models` (`/orca-models report`, `/orca-models refresh`) reads and edits the model table `orca-mode` reads, the file `ORCA_MODE_CONFIG` names (default `~/.config/orca-mode/models.json`).

## Develop

```sh
node --test 'plugins/orca/tests/*.test.mjs'
node --test plugins/orca/skills/orca-bot/scripts/setup.test.mjs
```

`tests/fixture.mjs` builds a scratch repo with every case the record hit: a rebased branch, a branch squashed on the same base, a squash-merged branch, a dirty trial migration, unpushed commits, a worktree held by a live helper, a worktree from outside the run, a worktree Orca does not manage, a todo card and two leftover folders. `tests/fake-orca.mjs` answers the Orca CLI from a JSON state file, logs every call, and refuses `--force`.

`tests/evals/trigger-evals.json` holds the trigger evals: eight requests that must load the skill and eight near misses that must not. `tests/evals/evals.json` holds the task evals, each run against a fresh fixture with a fake `orca` first on `PATH`, so no run can reach the real Orca.

`tests/orca-mode.test.mjs` covers the start rules, placement, nesting and the audit against `tests/fake-orca-mode.mjs`. `tests/replay.json` holds the 51 distinct `worker-start` calls the audit found in a real run, with names, paths and model IDs replaced. The tests replay them through the hook and the wrapper. The port tests start real servers on ports 47100 to 47199 and need `lsof`; they skip without it. `tests/evals/run-orca-mode-evals.mjs` runs `orca-mode-evals.json` and `orca-mode-trigger-evals.json` with and without the plugin, against a fake `orca` first on `PATH`.
