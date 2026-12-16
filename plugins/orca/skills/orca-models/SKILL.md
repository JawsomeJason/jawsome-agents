---
name: orca-models
description: 'Reports and refreshes the model and effort pick for each kind of Orca worker in the model table that orca-mode reads. Use when checking what the worker kinds run on, when the model picks may be stale after a new model generation, or when the table needs a new kind or a changed effort. Triggers include "/orca-models", "/orca-models report", "/orca-models refresh", "which model does a review worker use", "are the Orca models current", or "refresh the worker models". Reach for it even when the ask is one kind or one effort level. Wins over a general model-reference skill for what Orca workers run on; that skill stays the source of model facts.'
argument-hint: "[report | refresh]"
---

# Orca models

The table is the JSON file `ORCA_MODE_CONFIG` names, or `~/.config/orca-mode/models.json` when it is unset. `orca-mode` reads the same file, so an edit here changes the next worker start. When the file is a copy synced from a source file, edit the source and run the sync, or the next sync overwrites the edit. This skill holds no model facts. Each run reads them fresh from a model-reference skill, else the model provider's live documentation, else asks the user.

## No argument

Print this table and stop.

| Command | What it does | Example |
| --- | --- | --- |
| `/orca-models report` | Explains the current config and flags what looks off. Changes nothing. | `/orca-models report` |
| `/orca-models refresh` | Checks every kind against current model guidance and edits the file to match. | `/orca-models refresh` |

## report

1. Resolve the table path as above and read it. Read the current model list and effort guidance from the model-reference source.
2. List every kind: model, effort, what it is for.
3. Explain the other keys in plain words: `briefMustInclude` (lines every worker brief must carry), `headroom` (the capacity check before a start), `probes` (service checks) and `ports` (the dev-server port range).
4. Flag anything off:
   - a model that is not the newest in its line;
   - a `briefMustInclude` entry that names a file that does not exist;
   - a standing rule the table breaks (see Standing rules).

Report only. Edit nothing.

## refresh

1. Read the current model list. For each model the file uses or should use, read the model-reference guidance on choosing an effort level. When that list looks older than a model in use, check the provider's live documentation.
2. For each kind, ask two things: is the model still the current one in its line, and is the effort a sensible starting point for that kind of work.
3. Edit the file. Leave a kind unchanged when its pick holds, and say so.
4. Show the user the diff with one line of reasoning per change, citing the guidance. Land it by the rules of the repo that holds the source file.

## Standing rules

Keep these whatever the guidance says.

- One reviewer runs on a different model than the author, so a shared blind spot does not pass review.
- The strongest, costliest model never reviews.
- The two highest effort levels go only where a gain was measured, because their cost shows without a gain.

## Rules for the file

- Add no field until every reader of the file is found and tolerates it. `orca-mode` (`scripts/rules.mjs`) is one reader. When unsure, skip the field.
- Leave `briefMustInclude`, `headroom`, `probes` and `ports` alone. `report` flags them.
