# Why each rule exists

## Role

A session's role decides what it may do, and a brief can be stale or vague about it. Orca's worker list is the record. A session whose terminal handle owns a dispatch is a worker, a worker whose task is the parent of other dispatches is a sub-orchestrator, and any other session is a coordinator. `role` reads that list, so the hook and the wrapper apply the same answer.

## Placement

Starting on the coordinator's own machine first fills it while paired environments sit idle, and an overloaded machine swaps until every session on it slows. The wrapper tries each paired environment before this one and starts on the first that passes. A reading passes when the headroom command exits 0 and its last line is `ok`.

Two readings a minute apart, because one reading misses a start that is still loading. A measured start raised agent memory from 13 GB to 18.5 GB within 20 seconds and settled near 17 GB by 30 seconds, so a reading taken right after another start sees the machine before that load lands. A minute between readings covers that 30-second climb twice over.

An environment is skipped, with its reason in the start record, when its project is not set up there (`repo missing`), when it does not answer (`remote_runtime_unavailable` and the like), or when headroom says no. A remote headroom reading runs in an Orca terminal on that environment, not over a separate remote shell, because a login that works in Orca's terminals can fail in a plain remote shell. A per-environment command in the table's `headroom.environments` overrides that.

## Here

"Run it here" is the user's placement decision, and moving the work elsewhere would override it. Headroom still applies, because the user asked for a place, not for a thrashing machine. When the user also accepts the risk, `--override-headroom` carries their words into the start record, so the audit shows why the reading was ignored.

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

## Brief

A worker follows its brief over later mail, so a rule missing from the brief is a rule the worker never follows. The table lists the lines every brief must carry. The wrapper and the hook refuse a brief without them.
