---
name: orca-mode
description: The front door for every session that runs inside an Orca workspace. It finds the session's role (coordinator, sub-orchestrator or worker), routes each kind of Orca task to the right skill, and starts, places and nests workers through scripts that enforce the orchestration rules instead of leaving them to memory. Use when a session opens in an Orca workspace, and whenever asked to start a worker, offload or hand off work, orchestrate, fan out, spawn helpers, run something on a remote Orca environment, check headroom, nest workers under their parent, finish a worker that started helpers, or pick a port for a dev server. Reach for it even when the ask names one worker or one command, since a single wrong start leaves an unplaced, un-nested or wrongly modelled worker behind. Not for a review or other task the session does itself without another agent, and not for clicking through the Orca app's own windows.
compatibility: Requires Orca and its CLI and Node.js 20 or later. A headroom command that prints "ok" when a machine can take another session is needed for primary starts. Without one, the wrapper refuses them unless the user overrides.
---

# Orca mode

Orchestration rules kept in memory break. In one long run, 62 of 68 coordinator starts broke at least one rule, and the user corrected the coordinator 14 times about placement, headroom, models, helpers and releases. This skill moves every rule a machine can check into `scripts/orca-mode.mjs`, and keeps the rest here as short advice. [The audit behind this](references/findings.md).

## Every session

1. Invoke the `orchestration` skill and the `orca-cli` skill before the first Orca action, and take commands from them, because Orca's CLI changes between releases. If they do not load as skills, load them with `orca skills get orchestration` and `orca skills get orca-cli`.
2. Run `node scripts/orca-mode.mjs role`. It prints `coordinator`, `sub-orchestrator` or `worker`, read from Orca's own worker list, so the role never rests on what the brief claims. [Why](references/rules.md#role).
3. Check that the start hook is installed, as [install](references/install.md) shows. Without it, a raw `worker-start` that breaks a rule still runs.

## Route the task

| Task | Route |
| --- | --- |
| Work that goes to another agent and reports back | `orchestration`, started through `orca-mode.mjs start` |
| Worktrees, terminals, environments, Orca's own browser | `orca-cli`, before raw `git worktree` or an ad hoc shell |
| A service that answers on one environment only | `orca-mode.mjs doctor`, then the coordinator does the read |
| A dev server that needs a port, or one that must stop | `orca-mode.mjs port`, `release` and `sweep`, as [Dev-server ports](#dev-server-ports) shows |
| Winding a run down | `orca:orca-unwind` |

## Coordinator

- Start every primary worker with `node scripts/orca-mode.mjs start [--kind <kind>] -- <worker-start arguments>`. It reads headroom twice per environment, a minute apart, tries paired environments before this one, skips an environment whose repo is missing or which does not answer, nests the worktree, and checks the model table and the brief. [Why](references/rules.md#placement). The arguments after `--` are bare `worker-start` arguments, for example `node scripts/orca-mode.mjs start --kind tooling -- --environment local --spec-file <brief> --worktree new-child --name <name> --agent claude`.
- Leave `--environment` and `--on` off. The wrapper adds them. A `--environment local` it receives is not a placement decision, because the orchestration guide puts it on every start. Treat a user's "run it here" as `--here`. Placement never overrides it. Headroom still gates it, and only `--override-headroom "<the user's words>"` passes a failing reading, recorded in the start line. [Why](references/rules.md#here).
- Rebuild each brief from the current rules right before its start, because a worker follows its brief over later mail. The wrapper checks only that the required lines are present.
- Do environment-locked reads yourself. `doctor` shows which environment passes each probe, and you send the answer to the worker that asked.
- Release as workers finish, waiting 2 minutes after a worker's `worker_done` so a question or answer still in flight lands first: `orchestration worker-release --dispatch <id> --environment local`, then `node scripts/orca-mode.mjs release <worktree path>`, then `worktree rm` through Orca once the branch is pushed and the worktree is clean. The hook refuses the `worktree rm` while a server still listens there. [Why](references/rules.md#servers).
- Run `node scripts/orca-mode.mjs nest --apply` after a batch of starts. It sets the parent of any worker or helper Orca left un-nested. [Why](references/rules.md#nest).

## Sub-orchestrator

A worker that starts its own helpers.

- Start helpers on your own environment with `orca-mode.mjs start`, or a raw `worker-start --environment local --worktree new-child`. Helpers need no headroom check, because the coordinator alone gates primary workers.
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
- `release <path>...` or `release --mine` stops every process that listens inside each worktree and frees its lease. `--mine` means this session's worktree and its helpers' worktrees. It skips a worktree that another session shares or that has no parent worktree in Orca, because that one belongs to the coordinator or a sibling.
- `sweep [--fix]` lists listening node processes on `ports.watch` (default 6000 to 6199) whose worktree is gone, and `--fix` stops them. `doctor [--fix]` runs it on every environment.
- Put this line in every brief: "Take a dev-server port from `node <orca-mode folder>/scripts/orca-mode.mjs port`, never a number you pick, and run `node <orca-mode folder>/scripts/orca-mode.mjs release --mine` before worker_done."

## Brief lines

A worker follows its brief over later mail, so every brief carries these three lines. [Why](references/rules.md#brief).

- "Branch from and open the PR against the base branch `<branch>`." Fill in the branch the repo's pull requests target, read from the repo and never assumed: its agent rules first, then the base of its merged pull requests through the forge CLI, then its default branch.
- "Before the PR, run the repo's own pre-PR review skill if it has one, else a code review." Name no skill, because a skill one repo has is missing in the next.
- "The helper ban does not cover a subagent a required skill spawns itself. Helper workers stay Orca workers." A skill that names its own subagent, such as a comment review, stops without it.

## Rules the scripts enforce

Each refusal names its rule and the fix. [Why each exists](references/rules.md).

- `model-effort`, `model-table`: every start passes `--model` and `--effort`, as a pair from the model table.
- `spec`, `unknown-flag`: every start passes its brief as `--spec-file`, `--spec` or `--task`, and no option the start command lacks.
- `pin-local`: a start without `--on` passes `--environment local`.
- `nest`: a new worktree is `new-child`, never `new-top-level`.
- `worker-remote`: a worker never places work on another environment.
- `primary-wrapper`: a coordinator starts primaries through the wrapper.
- `brief`: the brief carries every line the table's `briefMustInclude` lists.
- `helpers-released`: no `worker_done` while a helper is unreleased.
- `servers-running`: no `worker_done` while a server listens in your worktree or a helper's, and no `worktree rm` while one listens in the worktree.

## Model table

The table lives outside this skill, in the JSON file `ORCA_MODE_CONFIG` names (default `~/.config/orca-mode/models.json`), because model IDs change faster than the rules. It maps each kind of task to a model and an effort, and also holds the brief lines, the headroom command and interval, the probes, and the port ranges. [Shape](references/schemas/rules.schema.json).

## Audit

`node scripts/audit.mjs <transcript.jsonl> --workers <transcripts folder>` scores every `worker-start` in a session transcript, and in the worker transcripts it finds, against the same rules, and prints the break rate per rule plus escalations, `terminal_not_found` errors, lost workers and the user's corrections. Correction counts come from a word match, so read `correctionList` before you quote one. [Output shape](references/schemas/audit.schema.json), [wrapper and hook output](references/schemas/orca-mode.schema.json).
