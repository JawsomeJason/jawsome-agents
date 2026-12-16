# Pinger replay

`scripts/pinger-replay.mjs` runs `ping.mjs` as it would have run when each ask was sent, on the pull requests and the chat history as they stood then. It compares the plan with what the user sent. It never posts and never calls the chat service. It reads `gh` only when `--fetch` is set.

## Inputs

- `--asks`: the saved asks, as for the [pinger table](pinger-table.md). The replay uses `ts`, `text` and `threadTs`.
- `--gh`: a folder of raw pull request timelines. The same query serves the table and the replay.
- `--config`: the ping config. The replay copies it and gives each layout group a placeholder subteam id when the group has none, so grouped channels still run.
- `--repos`: the repos to replay. Required.
- `--author`: the user's login on the code host. Without it the replay takes the most common author among the asked pull requests.
- `--repo-dir`: saved rulesets, for the required checks.
- `--teams`: a JSON map from a team slug to the logins of its members, for teams whose approval is not just any person's, such as `{"ui-sme": ["alice", "bob"]}`. A team not listed is satisfied by any person's approval, never by a bot's.
- `--fetch`: lists the user's pull requests created between `--since` and `--until` (by default 60 days before the first ask, up to today), then reads each missing timeline, `--jobs` at a time. Reading many pull requests at once can trip the host's rate limit. Rerun and it skips the files it already has.

## Run

```sh
node scripts/pinger-replay.mjs --asks asks.jsonl --gh gh/ --config ping.json --repos org/a,org/b --author login --repo-dir repo/ --out out/ --fetch
```

It writes `replay.json`, `replay-user-asks.csv` and `replay-script-only.csv`. [Shape of the output](schemas/pinger-replay.schema.json).

## How a replay run is built

- **The batch.** The open, non-draft pull requests of the user and of the configured dependency bots at that moment, which is what a run with no `--pr` reads. The replay fills in the stack parents the same way.
- **Reviews and requests.** Read from the timeline up to the moment. A review that was dismissed later still counts as live until its dismissal. A review request is dropped when that reviewer reviews.
- **Review decision.** Approved when someone approved, no one asks for changes and each pending team has an approving person. The saved record has no decision field, so this stands in for it.
- **Cold start.** `readySince` is the start of the window the ask falls in, so a pull request that went ready before the record began and was never asked is listed as needs-owner, not posted.
- **Checks.** Only the required ones, from the rulesets. A pull request with no required check data has no checks in the plan.
- **History.** The user's own earlier messages. Other people's replies have no times in the saved record, so a reviewer's question never turns into a reply action.
- **Clock.** The plan runs with the time of the ask as its current time, so the working-hours hold applies.

## Reading the result

- **Sent by the user.** Each pull request in a message the user sent gets one outcome. The script sends it (as a post, a re-ping or a nudge), holds it, skips it with the plan's reason, lists it as needs-owner, or never had it in the run, with the reason the replay found.
- **Sent only by the script.** Each pull request the plan would send that the user's message did not name. One entry is kept per pull request until the user asks for it. `askedLater` and `lag_h` say whether and how late the user did.

## Limits

- A run with no `--pr` is the upper bound for the script-only list. The user often names the pull requests, and then the script would send only those.
- Whether a thread was resolved at that time is not known. A thread counts as resolved when it is resolved now, so a block by a bot thread can be missed.
- Reactions on an ask and replies from other people have no times in the saved record, so a nudge is judged on reviews alone and can be sent for an ask someone had already answered. The step after a nudge, needs-owner, never appears, because the replay holds no nudges in its history.
- The inferred review decision keeps an approval after a later commit, and takes any person's approval for a team that `--teams` does not list. It can say approved where the code host would not.
- Merge conflicts at that time are not known. No pull request counts as conflicting.
- The base branch is the one the pull request has now.
