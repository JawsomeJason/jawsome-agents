# claudecode-styles

Claude Code only. Output styles that change how Claude Code shapes its replies.

| Style | What it does |
| --- | --- |
| `Sectioned Brief` | Puts the answer first as a heading, then short headed sections of one-line bullets, for a reader who scans. |

## Install

```sh
claude plugin marketplace add JawsomeJason/jawsome-agents
claude plugin install claudecode-styles@jawsome-agents
```

## Use

Pick it with `/output-style`, or set it in `settings.json`:

```json
{ "outputStyle": "claudecode-styles:Sectioned Brief" }
```

## Develop

```sh
node --test 'plugins/claudecode-styles/tests/*.test.mjs'
```
