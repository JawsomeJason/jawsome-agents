# Why each rule exists

## One batched read

Babysit reads one pull request at a time, at about six calls per poll, so a sweep over twelve open pull requests costs about seventy-two calls and one over a hundred costs hundreds. The sweep reads the same facts for every pull request in a few requests, so the cost grows by two calls per page of pull requests and not per pull request. That keeps a heartbeat cheap enough to run all day.

## Read only what changed

The code host gives one account 5000 GraphQL points an hour, shared by every agent that uses it, and a sweep that runs out fails every other agent too. A full sweep of 103 pull requests cost about 200 points, and the old gate cost the same each hour, because each pull request asked for nested lists of up to 100 review threads and 100 check contexts. `gh pr checks` costs 2 and `gh pr view` costs 1, so the lists were the cost, not the pull requests.

The sweep now lists every open pull request with scalars and one nested node (head commit's rollup state), keys each one on those fields, and reads in full only the pull requests whose key is new or differs from the previous snapshot. The rest reuse their previous row, with its triage fingerprints. When nothing changed, the gate costs the one listing. If the listing shows fewer than `budgetFloor` points left, or the host reports a rate limit, the gate makes no further calls, keeps the old files and exits 1, so a low budget never fails a run. The full read's nested pages are 30 threads and 50 checks, and the overflow paging reads the rest.

## Pages of 25

A request that reads 100 pull requests with their threads and checks is refused for exceeding the host's resource limits. Pages of 25 pass with the thread bodies read too. The number sits in one constant so a host with a tighter limit can lower it.

## All checks count, minus an ignore list

Owners want optional checks green too: in the record behind this skill, a non-required check the owner still wanted fixed was left red because only required checks counted. So every check counts unless `checks` is `required`. Some checks only the owner can clear, such as a visual review that waits for someone to accept new baselines; they go in `ignoreChecks`, and one of them failing or pending becomes an `accept-visual` row for the owner instead of work a model cannot finish.

## Verdict order

Conflict, behind, held, comments, failing checks, pending checks, then review, then unknown, then clean. A head with no checks at all while the same repository's other pull requests have them is `ci-held`: its workflow runs wait for approval, and in the record an agent reported such a pull request as having no red when nothing had run. A pull request the host calls blocked, or whose mergeability it has not finished computing, is `unknown` and not `clean`, since reporting it clean can end the heartbeat with work left. A conflict makes every other result stale, so it comes first. Review comes last because it waits on someone else, so it is a state to report and not work to do.

## Skip drafts

Moving a pull request between draft and ready is the author's own call, and a draft is usually not ready for CI or review fixes. The sweep leaves drafts out unless asked.

## Hands off ready, merge and pings

The sweep and the babysit runs it starts never run `gh pr ready` or its undo, never merge and ping nobody. Each is a decision about people, and the user takes it. A babysit run fixes what the verdict names and stops.

## Parents before children

A stacked pull request is rebased on its parent, so fixing the child first is wasted when the parent's fix moves it. The sweep prints each pull request's `stackParent` so the order is a lookup.

## GraphQL only

The sweep reads through GraphQL requests alone. `gh` prints a hint about waiting on an event listener for its pull request commands and REST reads, and never for a GraphQL request, so the sweep's output stays parseable with nothing to filter. A babysit run that reads a pull request with other `gh` commands can see the hint, and ignores it.

## The table

A person who asks "what needs what" wants one place that answers it, and an agent that rebuilds the answer each sweep words it differently each time. The table is rendered by a script from the sweep and decide's actions, with each row's lane and what it needs and the ledger's results at its head, so every sweep reads the same, and it keeps the last verdict of each pull request in a state file so the changes since the last sweep are a diff, not a guess. A pull request that left the sweep is listed as gone, because a merged or closed pull request and a skipped draft look the same to a diff.

## The gate

A schedule that starts a model every hour spends tokens on quiet hours. `gate.mjs` reads and decides without writing to the code host and exits 1 when no script or model action is due and the owner's rows are unchanged, so the run that follows only starts when there is something to do or to tell. It saves what it computed, so that run does not read again.

## Lanes

Each action is for a script, a model or the owner. The same mechanical step done by a model costs tokens and comes out differently each time, so anything a command can do is a script action. What only a person can decide (review, ready, merge, accepting visuals, a draft's conflict) is an owner row, because the sweep is hands off those.

## Script lane

`update-branch` exists because the most common red in the record was a merge commit built on a base that had since moved: a rerun of it cannot pass. `rerun-held` exists because a rerun of held runs was what cleared them. `rerun-failed` is for a flaky test a signature names, at most once per head, because a second identical rerun is a guess; after it the failure goes to a model with the signature's cause and remedy. `approve-expected` posts the configured comment only when every failing snapshot name in the log matches a file the pull request itself changed under `paths`, because approving snapshots the pull request did not cause hides a regression; when it declines, the check goes to the owner.

Before each write `act.mjs` reads the head commit again and records `skipped-moved` when it changed. In the record two sessions pushed the same branches and the same pushes were made three times over; a write against a head nobody swept acts on state nobody looked at.

## Clusters

One cause can fail many pull requests at once: a runner image change failed seven, a deleted package four. Fixing each pull request repeats the same fix, so a fingerprint failing on `clusterSize` or more pull requests with the same base gives one `fix-upstream` to the lowest-numbered one, and the rest wait as `held-by-upstream`.

## Fingerprints

Two logs of one failure differ in times, paths, hashes and numbers, so `triage.mjs` hashes the first error line with those normalised. The runner's closing line ("process completed with exit code") names no cause, so it is skipped when another error line exists. Each job's result is kept by job id, so a log is read once.

## Stacks

A stack is never updated pull request by pull request. Merging the base into each member of a stack was the change the owner rejected most strongly in the record. When any member is behind or in conflict, the root gets one `restack` and the members nothing for that cause.

## Conflicts on drafts

The same few shared list files conflicted on a dozen drafts each time the base moved. A draft may be abandoned, and resolving it costs a model run each time, so a draft's conflict is listed for the owner. On a ready pull request the script merges the base in, and a model resolves the conflict only when that merge failed at this head.

## Approved and behind

A push dismisses an approval, so an approved pull request that is only behind goes to the owner as `ready-or-merge` instead of being updated.

## Threads

Most bot review threads in the record were already fixed or outdated at the head. Each thread carries `outdated` and who spoke last, so an outdated one, or one the author answered last, needs nothing, and that is told apart without a model reading it.

## The ledger

Every script action and every model action, once done, is a line in `ledger.jsonl` keyed `<pr>@<headSha>:<kind>[:<fingerprint>]`. An hourly run that cannot see what the last one did repeats it, so an action whose key is done is dropped.

## The round stop

A fix that does not hold, tried at `maxRounds` different heads, is `stuck` and goes to the owner, because a fourth round of the same fix is the loop the owner's standing rule stops after three. Only fixing kinds count; merging a moving base in again is not a failed fix.

## Corrections

A correction the user gives in one run is lost to the next unless it is written down, so each is appended verbatim and dated to `corrections.md` beside the ledger. When asked to reflect or correct, the ledger and that file are the evidence, and a lesson lands as a test, signature or script change before prose, because a check runs every time and a sentence is followed some of the time.

## One run per check name

A host lists every run of a check on a commit, so a run cancelled when a newer one replaced it sits beside the newer one that passed. Counting both reports a green pull request as failing. The sweep keeps, for each check name, only the run that started last, which is what the host's own checks view shows.
