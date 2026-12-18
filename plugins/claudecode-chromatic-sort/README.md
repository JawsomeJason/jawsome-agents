# claudecode-chromatic-sort

Claude Code only. A read-only fetcher that saves the changed snapshots of pending visual-test builds, so a model run can judge each change from the images.

For each build in a list of `pull request link, build link` lines, `scripts/chromatic-sort.mjs` writes one folder holding the baseline, new and diff image of every changed snapshot, plus a `manifest.json` with the pull request title and body. It never accepts, denies or comments: the code holds no mutation, and the service client should carry read scopes only.

## Set up

1. In the Chromatic account settings, create an OAuth service client with the scopes `account:read`, `project:read` and `build:read`. Leave out `build:write`, so accepting and denying are impossible even if the code changed.
2. Store the client ID and secret in the macOS keychain. The script reads them there and never prints them.

```sh
security add-generic-password -a "$USER" -s chromatic-client-id -w
security add-generic-password -a "$USER" -s chromatic-client-secret -w
```

## Run

```sh
node plugins/claudecode-chromatic-sort/scripts/chromatic-sort.mjs [--pending <file>] [--out <dir>] [--only <pull request number>]
```

`--pending` defaults to `/tmp/babysitter-chromatic-pending`. `--out` defaults to a new timestamped folder under `~/.local/state/babysitter/chromatic/runs/`. The output is an `index.json` plus one folder per build.

The script exchanges the client credentials for a 60-minute token, asks for 5 tests per request, reads the rate-limit headers, and waits out a 429 using `Retry-After`.

## Test

```sh
node --test plugins/claudecode-chromatic-sort/tests/
```

The test replays a recorded two-page build against a fake server and checks the files, the manifest and that no query holds a mutation.
