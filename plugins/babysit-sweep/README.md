# babysit-sweep

Reads every open pull request of the user in a few batched calls, gives each a verdict, and runs the babysit skill only on the pull requests that need work. A sweep of twelve pull requests costs three calls where babysitting each one costs about seventy-two per poll.

The script never changes a pull request. It reads, prints JSON and exits. The agent decides what to run from the verdicts.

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
