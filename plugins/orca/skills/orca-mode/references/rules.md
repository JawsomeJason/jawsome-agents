# Why each rule exists

## Role

A session's role decides what it may do, and a brief can be stale or vague about it. Orca's worker list is the record. A session whose terminal handle owns a dispatch is a worker, a worker whose task is the parent of other dispatches is a sub-orchestrator, and any other session is a coordinator. `role` reads that list, so the hook and the wrapper apply the same answer.

## Placement

Starting on the coordinator's own machine first fills it while paired environments sit idle. The wrapper tries each paired environment before this one and starts on the first that passes. The coordinator's own machine never gates a start: when no paired environment passes, the worker starts here with no reading. A reading passes when the headroom command exits 0 and its last line is `ok`.

Two readings a minute apart, because one reading misses a start that is still loading. A measured start raised agent memory from 13 GB to 18.5 GB within 20 seconds and settled near 17 GB by 30 seconds, so a reading taken right after another start sees the machine before that load lands. A minute between readings covers that 30-second climb twice over.

An environment is skipped, with its reason in the start record, when its project is not set up there (`repo missing`), when it does not answer (`remote_runtime_unavailable` and the like), or when headroom says no. Only remote environments are read. A remote headroom reading runs in an Orca terminal on that environment, not over a separate remote shell, because a login that works in Orca's terminals can fail in a plain remote shell. A per-environment command in the table's `headroom.environments` overrides that.

## Here

"Run it here" is the user's placement decision, and moving the work elsewhere would override it. `--here` places on this machine with no headroom reading. `--override-headroom` matters only for a named remote `--on`, where it carries the user's words into the start record so the audit shows why a failing reading was ignored.

## Nest

A worktree nested under its parent shows its owner in Orca's sidebar, and wind-down finds it through the parent chain. A top-level worktree looks unowned, and cleanup either misses it or removes it while its owner still needs it. `new-child` nests at creation. When Orca cannot nest, such as a server too old to nest across machines, `nest --apply` sets the parent afterwards with `worktree set --parent-worktree`, which works on a running worker.

## Remote

Only the coordinator sees every environment and gates primary workers with headroom. A worker that starts work elsewhere bypasses that gate and creates a worker the coordinator cannot see. The worker writes the brief to a file and asks. The coordinator places the new worker and nests it under the worker.

## Done

A helper still running when its parent reports `worker_done` is left with no one to read its result, and wind-down later reports it lost. When the worker releases its helpers first and lists the tree in its report, the coordinator receives a run with no open helpers under that worker.

## Pin local

Without `--environment local`, a start follows `ORCA_ENVIRONMENT` or a pairing code in the shell. A worker on a paired server has those set, so an unpinned start can land on the coordinator's Orca instead of its own.

## Model table

A start with no `--model` and `--effort` runs on the app default, which is neither the cheap model nor the strong one the task needs. A pair outside the table is usually a stale rule copied from an old brief. When the user names a model, `--override-model` records their words.

## Barred model

The user bars one model family for every worker, subagent and reviewer, unless they allow it for a given use. Left to memory, a coordinator passes the barred ID anyway, so the wrapper and the hook refuse it. The user allows a model by adding its exact ID to the table's `allowModels`; the match ignores case, and neither `--override-model` nor an agent can lift it. The `claudecode-smart-usage` plugin's `block-fable.py` hook applies the same list to subagent spawns and `claude --model` launches, reading the same table.

## Review model

A review worker never runs on a model the table's `reviewNever` lists. The wrapper and the hook refuse a start on such a model when its `--kind` is `review`, or when its title or first two spec lines name a review (thermos, interrogate, review-pr, verifier, "review the" or "verify the"). `--override-model` does not lift this rule.

They also refuse a review start while the pstack model sheet lists such a model on a reviewer or judge line, because an inline `/pstack:interrogate` then sends work to that reviewer. `PSTACK_MODELS_PATH` sets the sheet's path. Runner lines and the `strongest judgment` line are not reviewer pools. `/setup-pstack` rewrites the whole sheet, so remove the model from those lines again after you run it.

## Start watch

A second opinion on the table's picks is worth having before anyone lets it decide, so `start` can ask a watcher. It never blocks: a model that disagrees with the table changes nothing, and a worker starts although the watcher fails.

The table's `startWatch` is `{ "command": [<argv>], "timeoutMs": <number> }`, with a 6000 ms default timeout. Just before the launch, `start` runs the command with this event on stdin:

```json
{
  "kind": "build",
  "table": { "model": "<id>", "effort": "<level>" },
  "spec": "<brief, first 6000 characters>",
  "models": { "<id>": "<what the table uses it for>" },
  "efforts": { "<level>": "<what the table uses it for>" }
}
```

`models` holds the table's models plus `allowModels`, and never a barred model. The watcher prints one JSON line. `start` adds `ts`, `kind`, `table` and `ms`, and appends the result to `start-watch.jsonl`, in `~/.config/orca-mode/` or at `ORCA_MODE_WATCH_LOG`. A non-zero exit, a timeout, or output that is not one JSON object with a string `status` becomes `{ "status": "failed", "error": "..." }`. A dry run and a start with no model or effort skip the watcher. A table pick that is not in `models` and `efforts`, such as a model passed by hand, logs `{ "status": "skipped" }` and runs nothing, since agreement with a choice that was never offered means nothing.

## Start pick

A table that sets `startPick` has `start` ask a picker for the model and effort of any start that leaves out `--model` or `--effort`, so every worker gets a pair judged from its own brief instead of one copied from its kind or from the session that starts it. The picker reads `{ "job", "caller", "for", "given", "fallback" }` on stdin: the brief, the working folder, the worker's name, the flags already passed and the `--kind` entry. It prints `{ "model", "effort", "sources" }`, where each source is `given`, `picked` or `fallback`, and logs its own pick. A flag passed by hand always wins, and a start with both flags runs no picker. When the picker exits non-zero, times out or prints no pair, `start` appends `{ "status": "pick-failed" }` to the start-watch log and takes the `--kind` entry; with no `--kind`, the start is refused, so no worker runs on the app default. A pair that comes from the judgment passes the `model-table` rule, since the picker's rules, not the table, decide it; `model-barred` still applies. The start watch, when set, runs after the pick and compares its own choice with whatever pair the start uses.

## Brief

A worker follows its brief over later mail, so a rule missing from the brief is a rule the worker never follows. The table lists the lines every brief must carry. The wrapper and the hook refuse a brief without them.

The base branch is read from the repo because a repo can open its pull requests against a release branch while its default branch goes stale. A worker told to branch from the default branch then diffs against files the release branch already has and reports changes it never made. The review line names no skill because a skill only one repo has fails in every other repo. The subagent line exists because a required skill that spawns its own subagent cannot finish when a blanket helper ban stops the spawn, and the review gets done by hand.

## Ports

Workers that pick a port by hand collide, and a number picked from a brief such as "a free port above 6110" goes stale as soon as another worker takes it. A lease file per machine, written under a lock, hands each worktree one port and returns it on a rerun, so parallel workers never choose the same one. It skips a port that is listening, whoever holds it, because a lease is no proof that the port is free. It drops the lease of a worktree whose folder is gone. The ranges live in the table's `ports` key, because the free range differs between machines: `range` is what a lease may use, `watch` is what `sweep` inspects, and `commands` names the processes `sweep` may stop (default `node`).

A lease is per machine. A worker on a paired environment leases from that environment's file, because it runs the verb there.

## Servers

`orca worktree rm` stops the terminals in a worktree but not a dev server a worker started with a shell background job, and Orca does not track that process. In one run, 21 Storybook servers outlived their worktrees on two machines, each holding its port and about 170 MB. `release` stops every listener whose working directory is inside the worktree, with SIGTERM and then SIGKILL after three seconds, and frees the lease. The hook refuses `worker_done` and `worktree rm` while one listens, so the refusal names the fix when the mistake happens. A server belongs to the nearest git worktree above its working directory, so releasing a worktree leaves the servers of a worktree nested inside it running. `--mine` skips a worktree that another session shares and the main checkout, because stopping its servers would stop the coordinator's or a sibling's. A worktree with no parent in Orca still counts as the worker's own, because a worker started in a top-level worktree owns it. When Orca names no worktree for a worker, `--mine` uses the linked git worktree it runs in.

`sweep` finds the ones already orphaned: a listener on the watched range whose working directory no longer exists. A server in a folder that exists is never stopped by `sweep`, because it may be unrelated work. It runs in `doctor` on every environment and in `orca-unwind`.

Limits: `lsof` reads only the processes of the current user, so a server run by another user is neither found nor stopped. A server that changes its working directory after it starts, or a worker's shell that never stops, is not tracked.

## Stop line trial

`stopLineTrial` lists `owner/repo#number` PRs that bots may ready or merge for a trial, whatever `stopLine` says. The guard reads the number from the `gh pr` positional, a PR URL or a `pulls/<n>` API path, so a bare `gh pr merge` or a graphql mutation stays blocked.
