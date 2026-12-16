# Why each rule exists

## One batched read

Babysit reads one pull request at a time, at about six calls per poll, so a sweep over twelve open pull requests costs about seventy-two calls and one over a hundred costs hundreds. The sweep reads the same facts for every pull request in a few requests, so the cost grows by two calls per page of pull requests and not per pull request. That keeps a heartbeat cheap enough to run all day.

## Pages of 25

A request that reads 100 pull requests with their threads and checks is refused for exceeding the host's resource limits. Pages of 25 pass with the thread bodies read too. The number sits in one constant so a host with a tighter limit can lower it.

## Required checks only

A failing optional check blocks nothing, so counting it sends the agent to fix a pull request that is mergeable. The host marks each check as required or not for a given pull request, and the sweep keeps only the required ones.

## Verdict order

Conflict, behind, comments, failing checks, pending checks, then review, then unknown, then clean. A pull request the host calls blocked, or whose mergeability it has not finished computing, is `unknown` and not `clean`, since reporting it clean can end the heartbeat with work left. A conflict makes every other result stale, so it comes first. Review comes last because it waits on someone else, so it is a state to report and not work to do.

## Skip drafts

Moving a pull request between draft and ready is the author's own call, and a draft is usually not ready for CI or review fixes. The sweep leaves drafts out unless asked.

## Hands off ready, merge and pings

The sweep and the babysit runs it starts never run `gh pr ready` or its undo, never merge and ping nobody. Each is a decision about people, and the user takes it. A babysit run fixes what the verdict names and stops.

## Parents before children

A stacked pull request is rebased on its parent, so fixing the child first is wasted when the parent's fix moves it. The sweep prints each pull request's `stackParent` so the order is a lookup.

## GraphQL only

The sweep reads through GraphQL requests alone. `gh` prints a hint about waiting on an event listener for its pull request commands and REST reads, and never for a GraphQL request, so the sweep's output stays parseable with nothing to filter. A babysit run that reads a pull request with other `gh` commands can see the hint, and ignores it.
