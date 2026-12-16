---
name: orca-bot
description: Gives an Orca bot the user's standing rules in one step with `/orca-bot setup`, and prints the `/orca-bot` subcommands. Use when a new bot needs its standing rules, when a bot reaches for a code-forge connector or stops at an Orca connector that isn't signed in, and when asked what `/orca-bot` can do. Triggers include "/orca-bot", "/orca-bot setup", "set up this bot", "teach the bot the gh rule", or "give the bot the standing rules". Reach for it even when the bot already has some of the rules, since a rerun never adds a rule twice. Wins over editing a bot's memory index by hand, which Orca reverts for any line removed that way; `orca-cli` owns the rest of bot management.
argument-hint: "setup [bot-name] [--dry-run]"
---

# Orca bot

Subcommands for Orca bots. The rules live in the JSON file `ORCA_BOT_RULES` names, default `~/.config/orca-bot/rules.json`, shaped by [the schema](references/schemas/rules.schema.json). Keep that file outside any public repo, since it holds the user's accounts. A bot's home is `~/.orca/bots/<name>/`. Only `setup` exists.

## No argument, or an unknown one

Print this table and stop:

| Command | What it does | Example |
| --- | --- | --- |
| `/orca-bot` | Prints this table | `/orca-bot` |
| `/orca-bot setup [name] [--dry-run]` | Writes the user's standing rules into the bot's memory | `/orca-bot setup dependency-updates` |

## Setup

Run it in a bot's session, where the bot's home is the current folder, or pass the bot's folder name.

```bash
node "${CLAUDE_PLUGIN_ROOT}/skills/orca-bot/scripts/setup.mjs" [name] [--dry-run]
```

The script writes two rules, each as one dated line in the bot's memory index with details in `memory/<topic>.md`:

- `vcs`: the code forge goes through its CLI, with the personal account as a one-command token prefix. The topic names are the user's to choose in the rules file.
- `connectors`: when an Orca connector isn't available, use the MCP server the session already has.

For each rule it does one of three things:

- A line already states the rule: nothing changes.
- A line covers the same subject but misses the rule: `orca bot memory forget` removes it, then the new line goes in. A line taken out by hand comes back.
- No line: the new line goes in above the existing ones, and `memory/<topic>.md` is written if it is missing.

It never touches `SOUL.md`, `AGENTS.md`, `CLAUDE.md` or `bot.json`. Reply with its output, one line per rule. `--dry-run` previews.

A new rule is one more entry in `RULES` in the script: its line, its note, and the two checks.
