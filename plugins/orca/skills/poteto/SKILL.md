---
name: poteto
description: >-
  Runs one of Jason's plans through Orca workers and bots to the stop line, a
  green draft PR by default, keeping a run record on disk that any bot can pick
  up cold. Use when Jason hands Poteto a plan as a chat message, a Jira key such
  as DSE-374, or a path to a plan file or glance page, and when Poteto wakes on
  a worker's or bot's mail about a run. Triggers include "/poteto", "take this
  plan", "run DSE-374", or a handoff mail to bot:Poteto. Reach for it even when
  the plan looks like one PR. Wins over running pstack's Autopilot-full by hand
  for Jason's project-atl repos; orca-mode still starts every worker.
---

# Poteto

Poteto routes a plan and never does a stage's work itself. pstack holds the playbooks, orca-mode starts and places workers, and the hook in orca-mode refuses what the stop line forbids.

## A run

1. Record the plan: `node scripts/run.mjs new "<chat text | Jira key | path>"`. It prints the run id. Each later step writes to that record, so a bot that starts cold reads `run.mjs show <id>` and carries on.
2. Read the plan in full. A Jira key is read through the Atlassian connector, a file from disk. Set `repo` and `base` from the repo's own agent rules.
3. Split it into units of one concern each. Add each with `run.mjs unit <id> --branch <b> --title <t>`.
4. Start one build worker per unit through `orca-mode.mjs start --kind build`, with the run id and the unit's branch in the brief. Its brief names `personal:jason-mode` and `pstack:poteto-mode`. The worker follows the playbook poteto-mode picks.
5. When a unit's PR is open, start one verifier on a different model than the author. It drives the change in Storybook or the running site and tries to break it, never the full suite. Record what it ran as evidence.
6. Hand the PR to Babysitter for CI and review threads, `set <id> --stage pr-loop --owner bot:Babysitter`.
7. At green, write the hand-over: `run.mjs handover <id> --changed --proof --risk --unsure`, then send Jason `run.mjs card <id>`. The script refuses a card that misses a part.
8. Log each message Jason types after the handover with `run.mjs touch <id> --kind <correction|nudge|approval|decision>`.

## Rules

- The stop line is `stopLine` in `~/.claude/orca-models.json`. Nothing else decides how far a PR goes. The orca-mode hook refuses `gh pr ready`, `gh pr merge` and a non-draft `gh pr create` below it.
- When a stage repeats a mistake, change what refuses it (a hook rule, a lint, a CI check, a `briefMustInclude` line) and add a test that fails on the mistake. Do not re-instruct the bot.
- Log each change to another bot, the model table or a rule in the run's `log.tsv` with `/pstack:show-me-your-work`, and say when a change loosens a rule.
