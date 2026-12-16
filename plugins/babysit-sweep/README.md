# babysit-sweep

Keeps the user's open pull requests free of red checks and unanswered review threads without merging, marking ready or pinging. A sweep of twelve pull requests costs a few calls where babysitting each one costs about seventy-two per poll.

The work runs as a pipeline. `sweep.mjs` reads every open pull request in batched calls. `triage.mjs` reads each failing job's log once and fingerprints its first error. `decide.mjs` is pure: from the snapshot, the ledger and the config it returns each pull request's next action in a script, model or owner lane. `act.mjs` runs the script lane and appends to the ledger. `table.mjs` writes the table of what each pull request waits on. `gate.mjs` runs sweep, triage and decide and exits 0 only when there is work, so an hourly schedule starts a model only then. `replay.mjs` runs decide over recorded snapshots.

## Install

```sh
npx skills add JawsomeJason/jawsome-agents --skill babysit-sweep
```

Copy `skills/babysit-sweep/references/config.example.json` to `~/.config/jawsome/babysit-sweep.json` and list your repositories. [Every key](skills/babysit-sweep/references/config.md) and [why each rule exists](skills/babysit-sweep/references/rules.md).

## Use

Ask `/babysit-sweep`, "babysit my open PRs" or "watch my PRs". Name pull requests to sweep only those. Ask for drafts to include them.

## Develop

```sh
node --test 'plugins/babysit-sweep/tests/*.test.mjs'
```

The tests inject a fake client and a fake `gh`, so they run the whole pipeline on fixtures. `decide.test.mjs` holds one golden snapshot per rule in `references/rules.md`. A sweep lists every pull request in one call per 100, then reads in full, two calls per page of 25, only those that are new or changed since the previous snapshot, plus one when a changed pull request's base is not the default branch.
