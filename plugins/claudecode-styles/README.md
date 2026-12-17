# claudecode-styles

Claude Code only. Output styles that change how Claude Code shapes its replies.

| Style | What it does |
| --- | --- |
| `Sectioned Brief` | Puts the answer first as a heading, then short headed sections of one-line bullets, for a reader who scans. |
| `Cards` | Makes every reply a decision (2 or 3 choices, one marked default) or a note, leads with its answer, draws what explains, and puts the rest under a final `Details` line. |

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

For Cards, use `claudecode-styles:Cards`. Cards uses a `Details` line, not an HTML `<details>` block, because the terminal prints raw tags.

## Develop

```sh
node --test 'plugins/claudecode-styles/tests/*.test.mjs'
```
