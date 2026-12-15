# Errors the record hit, and what settles each

Each entry names the error, its cause and what the script does about it. The replay fixture in the plugin's `tests/` folder reproduces every git case.

## `dispatch_inactive` on release

Releasing a worker that is still `ready` fails, because only a settled worker can be released. `settle` stops idle workers first and releases only settled ones, so it never sends that request.

## `terminal_not_found` on reply

A reply addressed to a worker whose pane has closed has no terminal to reach. `mail` sends to `dispatch:<id>`, which reaches the worker's durable mailbox and can reopen its session.

## A helper reported `lost`

The helper's worktree was removed while the helper still ran. `sort` leaves a worktree while any dispatch working in it, or any helper of its owner, is unsettled or has a live process. `remove` checks again just before each removal.

## Dispatches that still list as unreleased after release

The dispatches ran on a paired server. That server's own record shows each one released, yet the coordinator's list six minutes later still showed them as not released. The two records' timestamps are the only evidence, so the cause is inferred. The server's record is the one that counts. `settle` therefore releases each dispatch on the environment it ran on, lists the others under `notHere`, and reports `stillUnreleased` from that environment alone. A second cause is paging. The list returns at most 100 rows a page, and the script follows every page.

## Clean worktrees with HEAD on no remote

These were rebased or squash-merged elsewhere. In the fixture, a branch rebased onto a newer default branch has a different tree from its remote branch, so "same tree" alone misses it. The patch test catches it. A branch whose commits were squashed on the same base has the same tree, so the content is on the remote and the tree test is enough. A branch squash-merged into the default branch fails both tests, and the merge test catches it. "Same tree as the remote branch" is safe whenever it holds, but it is not enough on its own.

## A dirty trial migration

A trial run against a real call site leaves edits with no commits. `remove` saves them as a patch under `--notes`, then resets the worktree so the removal needs no `--force`.

## Leftover folders holding only caches

Removed worktrees can leave folders that hold only browser profiles and build caches. `remove` deletes them only when they hold caches alone and sit beside Orca's worktrees.

## Forge sign-in unusable over a remote shell

A forge CLI that signs in through the desktop keychain often fails in a remote shell. The git tests never need it. PR state is a last resort, and a failed lookup counts as unknown, never as merged.
