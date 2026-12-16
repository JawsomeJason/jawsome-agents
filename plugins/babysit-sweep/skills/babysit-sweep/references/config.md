# Config

Copy [config.example.json](config.example.json) to `~/.config/jawsome/babysit-sweep.json`, or point `--config` or `BABYSIT_SWEEP_CONFIG` at another path. Keep it outside any repo, because it names your repositories.

| Key | Meaning | Default |
| --- | --- | --- |
| `repos` | `owner/name` of every repository the sweep reads. `--repo` replaces it. | none |
| `author` | Whose pull requests to read, as the code host's search takes it. | `@me` |
| `drafts` | `true` makes the hourly gate read drafts too. A draft's red checks and threads are worked like any other; its conflicts are listed for the owner. | `false` |
| `checks` | `all` counts every check as red or waiting; `required` counts only the ones the host requires to merge. | `all` |
| `ignoreChecks` | Check names that never count. One of them failing or pending gives an `accept-visual` row for the owner. | none |
| `signatures` | A list of `{ "match", "cause", "remedy", "action"? }`. `match` is a regular expression tested against each log line; the first that matches is attached to the check. `action` is `rerun-failed` or `update-branch`, which a script then runs once per head. | none |
| `approvals` | A list of `{ "repo", "check", "comment", "snapshot", "paths" }`. When `check` fails in `repo`, a script posts `comment` once per head, but only if every name the `snapshot` regular expression captures (group 1) from the log matches a file the pull request changed under the `paths` prefix, compared with case and punctuation ignored. | none |
| `clusterSize` | How many pull requests on one base must fail with one fingerprint before it is fixed once upstream. | `3` |
| `budgetFloor` | The gate stops, keeps the old files and exits 1 when the cheap listing shows fewer points than this left in the hourly budget. See [Read only what changed](rules.md#read-only-what-changed). | `1000` |
| `maxRounds` | At how many different heads one fix may run before the pull request is `stuck`. | `3` |

With no `repos` and no `--repo`, the script stops and says so. It reads no repository the user did not name, because a sweep that guessed would babysit pull requests nobody asked about.

`SWEEP_PAGE` sets how many pull requests one full read asks for, 25 by default. A code host refuses a request that reads too much at once, so lower it if a sweep fails with a resource-limit error, and do not raise it.

The state directory, `--dir` on `gate.mjs`, defaults to `~/.config/jawsome/babysit-sweep/`. It holds `snapshot.json`, `actions.json`, `owner.json`, `ledger.jsonl`, `corrections.md` and `logs/`, the triage results kept by job.
