# babysit-sweep

Reads every open pull request of the user in a few batched calls, gives each a verdict, and runs the babysit skill only on the pull requests that need work. A sweep of twelve pull requests costs three calls where babysitting each one costs about seventy-two per poll.

`sweep.mjs` never changes a pull request. It reads, prints JSON and exits. The agent decides what to run from the verdicts.

Three more scripts do the repeated steps so a model does not: `table.mjs` writes the table of what each pull request needs and what changed since the last sweep, `catchup.mjs` merges the base branch into conflicting and behind pull requests, parents first, and `triage.mjs` reads a failing job's log and prints its first errors with any known cause.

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

The tests inject a fake client, so they run the whole sweep on a fixture. Only `ghClient` calls `gh`. A sweep reads every pull request in two calls per page of 25, plus one when a pull request's base is not the default branch.
