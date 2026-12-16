# Pinger table

`scripts/pinger-table.mjs` joins every review ask with its chat thread and the timeline of each pull request it names. The result is one row per ask and pull request, plus a summary. It reads only. It never posts, and its only network calls are the `gh` reads that `--fetch` makes. It does not change how `ping.mjs` decides or words a message.

## Inputs

- `--asks`: a JSONL file with one object per message the user posted that names a pull request. Keep `ts` and `text`. Add `threadTs` for a reply inside a thread, `replyCount`, and `scripted` when the ping script wrote it. Set `kind` to `fyi` for a message that is not an ask.
- `--threads`: a JSONL file with one object per thread, keyed by the root `ts`. Each reply carries `u` for who wrote it and `t` for a short text. The asker's own messages also carry `self`, and either `hand` or `scripted`.
- `--gh`: a folder of raw query results, one per pull request. `--fetch` fills it with one `gh api graphql` call per pull request, plus one per extra page of 100 timeline events. It skips a pull request whose file exists, so add `--refresh` to read them all again. The script exits 1 and lists the failures when a read fails.
- `--repo-dir`: optional folder of saved rulesets named `<repo>.ruleset.<id>.json`. Required checks come from them.
- `--config`: the ping config. The script reads `timezone` and `repos`.
- `--repos`: a comma-separated list that overrides the config. With neither, every repo named in the asks counts.

## Run

```sh
node scripts/pinger-table.mjs --asks asks.jsonl --threads threads.jsonl --gh gh/ --repo-dir repo/ --config ~/.config/jawsome/ping.json --out out/ --fetch
```

It writes `out/table.csv` and `out/observations.json`. [Shape of both](schemas/pinger-table.schema.json).

## How a row is judged

- **Green at ask time.** The newest commit before the ask, judged on its required checks, or on all checks when none of the required ones ran. A run counts as failing only if it had finished by the ask. A run still going or still queued counts as pending, and so does a required check that ran on an earlier commit of the pull request but has no run on the newest one. A required context that never ran as a check on the pull request is ignored, because it may be a commit status. Of several runs with one name, the one that started last before the ask counts. A pull request with no check data is `null`, not green.
- **Who answered.** The first review after the ask from a person who is not the author and not a bot. A bot review never counts.
- **Latency.** Wall-clock minutes from the ask. Nights and weekends are included.
- **Change since the previous ask.** A push, a human review or a dismissal between the two asks.
- **Double ping.** A repeat ask for the same pull request when both it and the earlier one are top-level posts. `repeatsNoChangeAnywhere` counts repeats with nothing new, in a thread or not.
- **Hand typed.** A message the asker typed by hand anywhere in the thread. The saved form has no per-message times, so each ask row of a thread repeats the same count. The ping script's own re-asks are marked `scripted`, so they do not count.

## Limits

- Chat latency is not measured. Thread replies carry no timestamps in the form saved here, so latency comes from the pull request reviews.
- A push is dated by its commit date, not by the time it reached the remote. A force push is dated by its own event.
- The query reads the last 40 commits, 15 check suites per commit and 50 runs per suite. A commit that goes over a cap shows `unknown`.
- Check data sits on commits still in the pull request. A force push or rebase drops the commit that was the head at ask time, and the row shows `unknown`. Check history is also kept for a limited time, so old pull requests show `unknown`.
