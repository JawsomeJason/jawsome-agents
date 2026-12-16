# Config

Copy [config.example.json](config.example.json) to `~/.config/jawsome/babysit-sweep.json`, or point `--config` or `BABYSIT_SWEEP_CONFIG` at another path. Keep it outside any repo, because it names your repositories.

| Key | Meaning | Default |
| --- | --- | --- |
| `repos` | `owner/name` of every repository the sweep reads. `--repo` replaces it. | none |
| `author` | Whose pull requests to read, as the code host's search takes it. | `@me` |
| `signatures` | A list of `{ "match", "cause", "remedy" }`. `triage.mjs` tests `match`, a regular expression, against each log line and prints the cause and remedy of every signature that matches. | none |

With no `repos` and no `--repo`, the script stops and says so. It reads no repository the user did not name, because a sweep that guessed would babysit pull requests nobody asked about.

`SWEEP_PAGE` sets how many pull requests one request reads, 25 by default. A code host refuses a request that reads too much at once, so lower it if a sweep fails with a resource-limit error, and do not raise it. | `signatures` | A list of `{ "match", "cause", "remedy" }`. `triage.mjs` tests `match`, a regular expression, against each log line and prints the cause and remedy of every signature that matches. | none |
