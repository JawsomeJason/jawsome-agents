# jawsome-agents

Agent skills that run in any harness that reads the [Agent Skills spec](https://agentskills.io/specification). Each skill uses only the spec's frontmatter and plain files, so the same folder installs in Claude Code, Codex, opencode and any other harness that loads skill folders. A plugin named `claudecode-*` is the exception: it holds mods and hooks for Claude Code alone.

## Plugins

| Plugin | What it does |
| --- | --- |
| `standards` | Mines a repo's review history into coding standards that agents follow while they write code there, each with its reason and the review comments behind it, and prunes the rules that don't change what agents write. |
| `guard` | `enforce` turns one convention into the cheapest check the toolchain runs (a type, a lint rule, a hook, a test) and proves it fires. `harden` sorts every step of a skill into code, a judgment-model question or the agent, then rebuilds it on the split you approve. |
| `playbook` | Applies team and personal playbook files over pstack's poteto-mode playbooks, and installs named packs of them into any repo as committed, hash-checked copies. See its [README](plugins/playbook/README.md). |
| `claudecode-smart-usage` | Claude Code only. Picks the reasoning effort for each prompt you send, and makes every subagent spawn name its model and effort. See its [README](plugins/claudecode-smart-usage/README.md). |
| `pocket-deck-kit` | Rules paraphrase, engine design, original glyphs and fonts, sound design and project playbook for building a private, non-monetized pocket trading-card game that plays like the original mobile card game on phone, tablet and desktop. `pocket-card-rules` is the rules paraphrase and engine design, `pocket-deck-glyphs` the original Energy and rarity glyphs and the fonts, `pocket-deck-sound` the audio catalogue and Web Audio architecture, `pocket-deck-playbook` the stack, milestones and definition of done. See its [README](plugins/pocket-deck-kit/README.md). |
| `reference-craft` | Skills for building against a reference UI. `reference-measure` turns screenshots and screen recordings into tagged, reproducible numbers (token colours with ΔE, layout in points, motion durations and easing or spring fits, audio onsets, loudness and ducking) while looking at few pixels. See its [README](plugins/reference-craft/README.md). |
| `youtube` | `youtube-transcript` finds a YouTube video from a link, a title or a photo of the player, and saves its timestamped transcript to a file for summaries and quotes. `youtube-later` lists your own "Later" playlist through gog and hands a saved video to `youtube-transcript`. See its [README](plugins/youtube/README.md). |
| `choosing-a-model` | Picks a model tier and reasoning effort for a job by capability, speed and cost, starts efficiency-first or capability-first, and settles the pick with an eval. See its [README](plugins/choosing-a-model/README.md). |
| `prompt-craft` | `spec` interviews you for the goal behind a task and writes a small spec with criteria set before the work. `skill-audit` checks a skill against the rules for triggering, one job, scripts and a lessons loop. `wiki` compiles saved sources into a linked markdown wiki and lints it. See its [README](plugins/prompt-craft/README.md). |

| `orca` | `orca-unwind` winds an Orca orchestration run down to the coordinator session on every environment it used. It settles workers in order, sorts each worktree into safe, back up first or leave alone, bundles unpushed work and removes the rest through Orca. See its [README](plugins/orca/README.md). | | `claudecode-styles` | Claude Code only. Output styles. `Sectioned Brief` puts the answer first, then short headed sections of one-line bullets for a reader who scans. See its [README](plugins/claudecode-styles/README.md). | | `ping` | Posts pull request review asks to a team chat channel in one fixed format, reusing earlier threads and never pinging twice. A script decides every message from pull request data and channel history, and the agent sends each one verbatim. Previews by default. See its [README](plugins/ping/README.md). | | `claudecode-ping-guard` | Claude Code only. Blocks any message to the ping channel that is not an unsent action from the `ping` plan. See its [README](plugins/claudecode-ping-guard/README.md). | Invoke `standards` as `/standards [command] [scope]`:

- `command` is one of `mine`, `write`, `review`, `prune` or `doctor`. With no argument, the skill shows a menu and waits.
- `scope` is a path or glob, an area from the generated standards, or a § number such as `§2`. A scope with no command runs `review` on it.

Use it in this order:

1. `mine` the review history into ranked conventions.
2. `write` the standards skill into the repo.
3. `prune` the rules agents already follow without being told.
4. Write code. Agents load the generated standards while they edit the files the rules cover.
5. Optionally, `review` a diff: it adds a standards pass on top of an ordinary review and never replaces it.

Run `doctor` now and then to catch drift.

## Status

The `review` pass showed no lift over a plain review in our tests on two repos, one of them `cli/cli`: reviewers given the standards did not beat a plain review at catching the human reviewers' convention comments. So the product is the writing rules, and `prune` is its measure: for each rule, how often agents follow it with and without being told. The first prune results ran on one harness and an uncalibrated grader, so every decision in them is provisional until more harnesses and human-labeled calibration confirm it.

## Install

### Claude Code

```text
/plugin marketplace add JawsomeJason/jawsome-agents
/plugin install standards@jawsome-agents
/plugin install guard@jawsome-agents
/plugin install claudecode-smart-usage@jawsome-agents
/plugin install playbook@jawsome-agents
/plugin install pocket-deck-kit@jawsome-agents
/plugin install reference-craft@jawsome-agents
/plugin install youtube@jawsome-agents
/plugin install choosing-a-model@jawsome-agents
/plugin install prompt-craft@jawsome-agents
```

### Every other harness

```sh
npx skills add JawsomeJason/jawsome-agents --skill standards
npx skills add JawsomeJason/jawsome-agents --skill enforce --skill harden
npx skills add JawsomeJason/jawsome-agents --skill playbook --skill setup --skill learn
npx skills add JawsomeJason/jawsome-agents --skill pocket-card-rules --skill pocket-deck-glyphs --skill pocket-deck-playbook --skill pocket-deck-sound
npx skills add JawsomeJason/jawsome-agents --skill reference-measure
npx skills add JawsomeJason/jawsome-agents --skill youtube-transcript
npx skills add JawsomeJason/jawsome-agents --skill ping
npx skills add JawsomeJason/jawsome-agents --skill orca-unwind
npx skills add JawsomeJason/jawsome-agents --skill spec --skill skill-audit --skill wiki
```

The [skills CLI](https://skills.sh) asks which harnesses to install into, then links the skill into each one's skills folder. `standards`, `enforce`, `harden`, `playbook`, `setup`, `learn`, `pocket-card-rules`, `pocket-deck-glyphs`, `pocket-deck-playbook`, `pocket-deck-sound`, `reference-measure`, `youtube-transcript`, `ping`, `orca-unwind`, `spec`, `skill-audit` and `wiki` are the portable skills here, so they are the ones the CLI lists. `enforce` and `harden` hand work to each other, so install both.

### A repo that commits its skills with rulesync

Add this to `sources` in `rulesync.jsonc`, then run `rulesync install`:

```jsonc
{
  "source": "JawsomeJason/jawsome-agents:plugins/playbook/skills",
  "skills": ["playbook"],
}
```

Keep the repo path in `source`, after a colon. rulesync locks by `source`, so a second entry that differs only in a separate `path` key is skipped without an error. A skill install is complete: `playbook doctor` passes it with no plugin, and agents run its script by path.

## Packs

`packs/<name>/` holds playbooks that any repo can install with the `playbook` command, as committed copies pinned in a lock:

```sh
playbook install jawsome --from JawsomeJason/jawsome-agents
```

`jawsome` holds two standalone playbooks with no tie to any team: `auditing-agent-rules` and `testing-in-the-browser`.

## Develop

```sh
npm install                                        # once, for the formatter
npm run format                                     # reflow every Markdown file
node scripts/lint.mjs                              # lint the repo's skills and docs
node --test 'scripts/*.test.mjs'                   # tests for the lint and test-harnesses.mjs
node --test 'plugins/standards/tests/*.test.mjs'   # tests for the standards scripts
node --test 'plugins/playbook/tests/*.test.mjs'   # tests for playbook
node --test 'plugins/reference-craft/tests/*.test.mjs'  # tests for the reference-craft scripts
node --test 'plugins/ping/tests/*.test.mjs'  # tests for ping
node --test 'plugins/orca/tests/*.test.mjs'  # tests for orca-unwind
node --test 'plugins/claudecode-styles/tests/*.test.mjs'  # tests for claudecode-styles
node scripts/test-harnesses.mjs                    # real runs in each installed harness
node plugins/guard/tests/eval.mjs                  # guard's routing and behavior evals, in real Claude Code sessions
```

CI runs the format check, the lint and every test suite. The harness test needs each harness's login and spends real usage, so it runs by hand: in a temp home per harness, it installs the skills, invokes `standards` with no argument and checks that the menu prints. A harness that isn't installed or isn't logged in shows as skipped. Pass `--keep` to keep the temp homes for debugging.

### Add a plugin

1. Read [AGENTS.md](AGENTS.md). It holds the rules every skill follows and the reason for each.
2. Create `plugins/<name>/skills/<skill>/SKILL.md`, with optional `references/`, `scripts/` and `assets/` beside it. A `claudecode-*` plugin follows the rules in AGENTS.md under "Claude Code-only plugins" instead.
3. Add `plugins/<name>/.claude-plugin/plugin.json` and an entry for the plugin in `.claude-plugin/marketplace.json`.
4. Run the lint and the tests, then `node scripts/test-harnesses.mjs`.

## License

MIT. See [LICENSE](LICENSE).
