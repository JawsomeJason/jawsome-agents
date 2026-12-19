# claudecode-smart-usage

A Claude Code plugin that spends reasoning effort where it pays. It does two things:

- **Auto effort.** When you send a prompt, a mod asks TypeSafe's Jev judgment model which effort fits the task (`low`, `medium`, `high`, `xhigh` or `max`) and applies it to that turn.
- **Picked subagents.** A hook sends each subagent call's description and prompt to the shared model pick and fills in the model and effort the call left out, so every subagent runs on an explicit pair. A model or effort the call names wins. When Jev fails or takes longer than 2.5 seconds, the hook fills `sonnet` and `medium`. It never blocks the call. A fork is exempt, since it always runs on the parent's model and effort.
- **Shared model pick.** `scripts/model-pick/model-pick.mjs` asks Jev four questions about a job: how much reasoning it takes, whether it writes code, whether it reviews others' work and whether it speaks for the user. `decide()` maps the answers to a model and effort. Orca bots, orca-mode worker starts and the subagent hook all use it. Every pick appends one line to `model-picks.jsonl` in the Claude Code config folder, or to the file `MODEL_PICKS_LOG` names. The line holds the caller, what it picked for, the payload hash, Jev's model and answers, the pick, the rules version and the source of each value: `given`, `picked` or `fallback`.
- **No Fable.** A second hook blocks a subagent spawn, and a `claude ... --model` launch in a shell command, that names a Fable model. To allow one, add its exact model ID to `allowModels` in the orca-mode model table, the file `ORCA_MODE_CONFIG` names or else `~/.config/orca-mode/models.json`. The table has no such key by default.

`hooks/tiers.ts` holds the effort levels the mod asks about.

- **Watch-only model check.** A script, `scripts/jev-watch/jev-watch.mjs`, asks Jev whether it agrees with the model and effort the orca-mode table picked for a worker, and logs the answer. It never blocks or changes a start. See [Watch worker model picks](#watch-worker-model-picks).

It works in Claude Code only. It is a mod and hooks, with no portable skills, so `npx skills add` finds nothing in it.

## Install

```text
/plugin install claudecode-smart-usage --marketplace JawsomeJason/jawsome-agents
```

Or add the marketplace first, then install from it:

```text
/plugin marketplace add JawsomeJason/jawsome-agents
/plugin install claudecode-smart-usage@jawsome-agents
```

## Settings

Set these in `/config`, or under `pluginConfigs` in your settings file.

| Option | Default | What it does |
| --- | --- | --- |
| `mode` | `auto` | `auto` applies the picked effort to the turn's first request when Jev answers within 0.9 seconds of Enter, and the status line shows the level it applied. `suggest` shows a band above the prompt with **Apply** and **Dismiss** instead; an applied level stays on each request in the chat until you run `/effort`. `off` sends nothing. |
| `threshold` | `0.6` | The minimum probability Jev must give its pick before the mod acts. The default is untuned. |
| `skipUnder` | `30` | A follow-up shorter than this many characters keeps the current effort without asking Jev. `0` asks every time. |
| `tiersFile` | empty | An absolute path to your own tiers file. See below. |

### Your own tiers

Copy the object in `hooks/tiers.ts` into a JSON file, edit the effort descriptions or the model tiers, and set `tiersFile` to its path. The mod reads `efforts` from it. A file that can't be read or parsed falls back to `hooks/tiers.ts`.

## Watch worker model picks

`orca-mode.mjs start` can run a watcher just before it launches a worker. This one sends Jev the brief and the worker's kind, and asks two `choice` questions through the TypeSafe SDK, pinned to `jev-1.16.0` with no retries and a 5 second budget: which model, and which effort. The choices are exactly the models and efforts in the orca-mode table, plus `allowModels`, and never a barred model. The worker starts whatever Jev says, and also when the call fails or times out.

Set it up once:

1. Install the SDK outside the repo, since plugins ship no `node_modules`: `npm install --prefix ~/.config/orca-mode/jev-watch --no-package-lock @typesafe-ai/sdk@0.7.0`. It needs Node 22 or newer. `JEV_WATCH_SDK_DIR` names a different install folder.
2. Add this to the orca-mode model table, with the path of your checkout:

```json
"startWatch": { "command": ["node", "<checkout>/plugins/claudecode-smart-usage/scripts/jev-watch/jev-watch.mjs"], "timeoutMs": 6000 }
```

The script reads `TYPESAFE_API_KEY` from the environment. Without it, on macOS, it reads the login keychain entry with service `TypeSafe API` and account `TYPESAFE_API_KEY`. It hands the key to the client in memory only, so the key is never exported, written or logged.

Each start appends one line to `~/.config/orca-mode/start-watch.jsonl`, or to the file `ORCA_MODE_WATCH_LOG` names:

```json
{
  "status": "ok",
  "jev": { "model": "claude-opus-5-5", "effort": "medium" },
  "confidence": { "model": 0.91, "effort": 0.64 },
  "agree": { "model": true, "effort": true, "both": true },
  "jevModel": "jev-1.16.0",
  "ts": "2026-12-19T18:40:00.000Z",
  "kind": "build",
  "table": { "model": "claude-opus-5-5", "effort": "medium" },
  "ms": 812
}
```

`status` is `ok`, `error`, `timeout`, `no-key`, `sdk-missing` (step 1 was skipped), `skipped` (the table pick was not among the choices, as with a hand-passed model) or `failed` (the watcher exited non-zero or was killed after `timeoutMs`). Only `ok` carries `jev`, `confidence` and `agree`. Every other status except `no-key` and `sdk-missing` adds an `error` text. `kind` is `null` when the start named no kind. Count agreement with `jq -s 'map(select(.status=="ok")) | group_by(.agree.both) | map({both: .[0].agree.both, n: length})' ~/.config/orca-mode/start-watch.jsonl`.

## What it needs and costs

- **Auto effort** needs `TYPESAFE_API_KEY` in the environment Claude Code starts from. It is optional: without the key, or without a network, the mod stays silent and the session keeps its own effort.
- Each prompt you type costs one Jev call, except short follow-ups under `skipUnder`. The call sends the prompt text, plus the previous prompt when it came within 15 minutes, to `https://api.typesafe.ai/v1/systemone` and nowhere else.
- **Deliberate subagents** needs `python3` on the path and no key.
- **The watcher** costs one Jev call per worker start, sending the brief's first 6000 characters to `https://api.typesafe.ai/v1/systemone` and nowhere else.

## Limits

The mod API can rewrite the effort of each model request, but it has no call that sets the chat's own effort setting. So Claude Code's effort label and footer keep showing the chat's setting while the mod's level is in force. The status line says when that is the case.

## Check it

```sh
claude plugin validate plugins/claudecode-smart-usage
claude plugin test plugins/claudecode-smart-usage             # the mod's engine tests
bats plugins/claudecode-smart-usage/tests/block-fable.bats
node --test 'plugins/claudecode-smart-usage/tests/*.test.mjs'   # the watcher, the model pick and its hook
bun plugins/claudecode-smart-usage/scripts/eval.ts            # live Jev picks for six reference prompts; needs the key
```

## Credit

The effort rubric in `hooks/tiers.ts` comes from Ben AI's video on choosing Claude's effort level.
