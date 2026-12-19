---
name: orca-mode
description: "The front door for every session that runs inside an Orca workspace: it finds the session's role (coordinator, sub-orchestrator or worker) and routes each kind of Orca task to the right skill. Use when a session opens in an Orca workspace, and whenever asked to start a worker, offload or hand off work, orchestrate, fan out, spawn helpers, run something on a remote Orca environment, check headroom, nest workers under their parent, finish a worker that started helpers, or pick a port for a dev server. Reach for it even when the ask names one worker or one command. Wins over `orchestration` and `orca-cli` for starting and placing workers. Not for a review or other task the session does itself without another agent, and not for clicking through the Orca app's own windows."
compatibility: Requires Orca and its CLI and Node.js 20 or later. A headroom command that prints "ok" when a machine can take another session is needed to place a primary start on a paired environment. Without one, the wrapper starts it on this machine.
---

# Orca mode

Orchestration rules kept in memory break. In one long run, 62 of 68 coordinator starts broke at least one rule, and the user corrected the coordinator 14 times about placement, headroom, models, helpers and releases. This skill moves every rule a machine can check into `scripts/orca-mode.mjs`, and keeps the rest here as short advice. [The audit behind this](references/findings.md).

## Every session

1. Invoke the `orchestration` skill and the `orca-cli` skill before the first Orca action, and take commands from them. If they do not load as skills, load them with `orca skills get orchestration` and `orca skills get orca-cli`.
2. Run `node scripts/orca-mode.mjs role`. It prints `coordinator`, `sub-orchestrator` or `worker`, read from Orca's own worker list. [Why](references/rules.md#role).
3. Check that the start hook is installed, as [install](references/install.md) shows. Without it, a raw `worker-start` that breaks a rule still runs.

## Route the task

| Task | Route |
| --- | --- |
| Work that goes to another agent and reports back | `orchestration`, started through `orca-mode.mjs start` |
| Worktrees, terminals, environments, Orca's own browser | `orca-cli`, before raw `git worktree` or an ad hoc shell |
| A service that answers on one environment only | `orca-mode.mjs doctor`, then the coordinator does the read |
| A dev server that needs a port, or one that must stop | `orca-mode.mjs port`, `release` and `sweep`, as [Dev-server ports](#dev-server-ports) shows |
| Winding a run down | `orca-unwind` |

## Coordinator

- Start every primary worker with `node scripts/orca-mode.mjs start [--kind <kind>] -- <worker-start arguments>`. It reads headroom twice per paired environment, a minute apart, tries those before this one, skips an environment whose repo is missing or which does not answer, falls back to this machine with no reading, nests the worktree, and checks the model table and the brief. [Why](references/rules.md#placement). The arguments after `--` are bare `worker-start` arguments, for example `node scripts/orca-mode.mjs start --kind tooling -- --environment local --spec-file <brief> --worktree new-child --name <name> --agent claude`.
- Leave `--environment` and `--on` off. The wrapper adds them. A `--environment local` it receives is not a placement decision. Treat a user's "run it here" as `--here`. Placement never overrides it. This machine never needs a headroom reading: `--here`, and the fallback when no paired environment passes, place here without one. `--override-headroom "<the user's words>"` matters only for a named remote `--on` whose reading fails. [Why](references/rules.md#here).
- Rebuild each brief from the current rules right before its start. The wrapper checks only that the required lines are present.
- Do environment-locked reads yourself. `doctor` shows which environment passes each probe, and you send the answer to the worker that asked.
- Release as workers finish, waiting 2 minutes after a worker's `worker_done` so a question or answer still in flight lands first: `orchestration worker-release --dispatch <id> --environment local`, then `node scripts/orca-mode.mjs release <worktree path>`, then `worktree rm` through Orca once the branch is pushed and the worktree is clean. The hook refuses the `worktree rm` while a server still listens there. [Why](references/rules.md#servers).
- Run `node scripts/orca-mode.mjs nest --apply` after a batch of starts. It sets the parent of any worker or helper Orca left un-nested. [Why](references/rules.md#nest).

## Sub-orchestrator

A worker that starts its own helpers.

- Start helpers on your own environment with `orca-mode.mjs start`, or a raw `worker-start --environment local --worktree new-child`. Helpers need no headroom check.
- Never pass `--on`. Write the brief to a file and ask your coordinator to start it on the other environment. The hook refuses `--on` from a worker and says this. [Why](references/rules.md#remote).
- Send environment-locked reads up to the coordinator.
- Before `worker_done`, release every helper with `orchestration worker-release --dispatch <id> --environment local`, run `node scripts/orca-mode.mjs release --mine` to stop the servers in your worktree and your helpers' worktrees, and list your helper tree in the body. `nest` prints the tree. The hook refuses `worker_done` while a helper is unreleased or a server still runs. [Why](references/rules.md#done).

## Worker

- Follow the brief, including its PR loop, and send questions up with `orchestration ask`.
- Take the port for a dev server from `node scripts/orca-mode.mjs port`, never a number you pick. Before `worker_done`, run `node scripts/orca-mode.mjs release --mine`. [Why](references/rules.md#ports).
- When `reply --id` fails with `terminal_not_found`, the asker's pane has closed. Send the answer with `orchestration send --to dispatch:<id>`, which reaches the asker's durable mailbox.

## Dev-server ports

A dev server needs a port that no other worktree holds, and it must stop when its worktree goes. Three verbs do this, per machine. [Why](references/rules.md#ports).

- `port [<worktree path>]` leases a free port from the table's `ports.range` (default 6100 to 6199) to the worktree, defaulting to the one you are in. It prints the number. A rerun returns the same number. It never hands out a port that is listening or leased to another worktree.
- `release <path>...` or `release --mine` stops every process that listens on a `ports.watch` port inside each worktree, never the agent that runs it, and frees its lease. `--mine` means this session's worktree and its helpers' worktrees. It skips a worktree that another session shares or the main checkout. A worker whose own worktree resolves to none falls back to the linked git worktree it runs in, so `--mine` never fails inside its own worktree. A coordinator with no path is still refused.
- `sweep [--fix]` lists listening node processes on `ports.watch` (default 6000 to 6199) whose worktree is gone, and `--fix` stops them. `doctor [--fix]` runs it on every environment.
- Put this line in every brief: "Take a dev-server port from `node <orca-mode folder>/scripts/orca-mode.mjs port`, never a number you pick, and run `node <orca-mode folder>/scripts/orca-mode.mjs release --mine` before worker_done."

## Brief lines

A worker follows its brief over later mail, so every brief carries these three lines. [Why](references/rules.md#brief).

- "Branch from and open the PR against the base branch `<branch>`." Fill in the branch the repo's pull requests target, read from the repo and never assumed: its agent rules first, then the base of its merged pull requests through the forge CLI, then its default branch.
- "Before the PR, run the repo's own pre-PR review skill if it has one, else a code review." Name no skill.
- "The helper ban does not cover a subagent a required skill spawns itself. Helper workers stay Orca workers." A skill that names its own subagent, such as a comment review, stops without it.

## Rules the scripts enforce

Each refusal names its rule and the fix. [Why each exists](references/rules.md).

- `model-effort`, `model-table`: every start passes `--model` and `--effort`, as a pair from the model table.
- `spec`, `unknown-flag`: every start passes its brief as `--spec-file`, `--spec` or `--task`, and no option the start command lacks.
- `pin-local`: a start without `--on` passes `--environment local`.
- `nest`: a new worktree is `new-child`, never `new-top-level`.
- `worker-remote`: a worker never places work on another environment.
- `primary-wrapper`: a coordinator starts primaries through the wrapper.
- `model-barred`: no start on a barred model family unless the table's `allowModels` lists that exact model ID. `--override-model` does not lift it. [Why](references/rules.md#barred-model).
- `review-model`, `pstack-pool`: no review start on a model the table's `reviewNever` lists, and none while the pstack model sheet lists such a model in a reviewer or judge pool. [Why](references/rules.md#review-model).
- `brief`: the brief carries every line the table's `briefMustInclude` lists.
- `helpers-released`: no `worker_done` while a helper is unreleased.
- `stop-line`: below the table's `stopLine`, no `gh pr ready`, `gh pr merge`, non-draft `gh pr create` or the matching API mutations, in any session, bots included. Repos under `stopLineExempt` are outside it, and so are the exact PRs in `stopLineTrial` (`owner/repo#number`). Only a coordinator outside a bot's folder may pass `ORCA_STOP_LINE_OVERRIDE="<the user's words>"`.
- `ci-suite`: no whole test suite on this machine (`pnpm test`, `vitest run` with no paths, `nx run-many -t test`, `turbo run test`, and a whole package's suite). Tests for named files and `--changed` pass.
- `servers-running`: no `worker_done` while a server listens in your worktree or a helper's, and no `worktree rm` while one listens in the worktree.

## Start watch

A table that sets `startWatch` has `start` run a watcher command just before it launches a worker. The watcher gets the kind, the table's model and effort, the brief and the closed set of choices on stdin, and prints one JSON line. The wrapper appends that line to the start-watch log and launches the worker whatever the watcher says: a failure, a timeout or a bad line is logged, never acted on. [Why and shape](references/rules.md#start-watch).

## Start pick

A table that sets `startPick` has `start` run a picker on the brief of any start that leaves out `--model` or `--effort`, and use the pair it prints. A flag passed by hand wins. When the picker fails, the start takes the `--kind` entry, and with no `--kind` it is refused. [Why and shape](references/rules.md#start-pick).

## Model table

The table lives outside this skill, in the JSON file `ORCA_MODE_CONFIG` names (default `~/.config/orca-mode/models.json`). It maps each kind of task to a model and an effort, and also holds the brief lines, the headroom command and interval, the probes, and the port ranges. [Shape](references/schemas/rules.schema.json).

## Audit

`node scripts/audit.mjs <transcript.jsonl> --workers <transcripts folder>` scores every `worker-start` in a session transcript, and in the worker transcripts it finds, against the same rules, and prints the break rate per rule plus escalations, `terminal_not_found` errors, lost workers and the user's corrections. Correction counts come from a word match, so read `correctionList` before you quote one. [Output shape](references/schemas/audit.schema.json), [wrapper and hook output](references/schemas/orca-mode.schema.json).
