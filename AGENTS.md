# Repo conventions

These rules apply to every agent and person who edits this repo, in any harness.

## Layout

- `plugins/<name>/skills/<skill>/` holds each skill: `SKILL.md`, plus optional `references/`, `scripts/` and `assets/`.
- `plugins/<name>/.claude-plugin/plugin.json` and the root `.claude-plugin/marketplace.json` are thin install wrappers. They live outside `skills/`, and skills never depend on them.
- `plugins/<name>/.codex-plugin/plugin.json` and the root `.agents/plugins/marketplace.json` are the Codex install wrappers, for a plugin that ships them.
- `packs/<name>/` holds a shared pack for the `playbook` command: `pack.json` and `playbooks/*.md`, with optional `skills/` and `rules/`. Pack text follows the Identity rule, because a pack installs into any repo. CI lints packs with `playbook check --packs .`, which any repo that holds packs can run, and `packs/config.json` may name words every stem must carry.
- `scripts/` holds repo tooling: the lint with its rules file and fixtures, and `test-harnesses.mjs`, each with its tests.
- Users of other harnesses install portable skills with the skills CLI, which reads `.claude-plugin/marketplace.json`. Each portable plugin's entry lists its skills under `skills`, so the CLI finds and groups them from the manifest. Only a search that finds nothing, or a run with `--full-depth`, walks the whole tree, where the lint fixtures' `SKILL.md` files would show up too.

## Skills follow the Agent Skills spec only

Read the [spec](https://agentskills.io/specification) before writing a skill. It is the most stable surface across harnesses, so a skill uses nothing beyond it.

- Frontmatter uses spec keys only: `name`, `description`, `license`, `compatibility`, `metadata`, `allowed-tools`.
- Extension keys are allowed only when listed in `extensionKeys` in `scripts/lint-rules.json`. Each must be one that harnesses ignore when they don't know it, and the harness smoke test must prove a skill carrying it still loads, because an unknown key some harness rejects breaks the skill there.
- `name` matches its directory, has at most 64 characters, and uses lowercase letters, digits and single hyphens.
- `description` stays within 1024 characters and says both what the skill does and when to use it.
- The `SKILL.md` body stays under 5000 tokens. Rules sit in `SKILL.md` as one-liners, each linking to a file in `references/` that holds its examples.
- No fenced code block in `SKILL.md` runs past 10 lines. Longer code goes in `references/`.

## Durability

Skills must keep working as harnesses, models, vendors and runtimes change around them.

- **Harness tools.** Describe actions with verbs: run, spawn a subagent, ask the user. Never name a harness's tool.
- **Models.** Name no model family or model ID, and make no claim about what a model can do.
- **Vendors.** Name no vendor or hosted service. Describe an optional capability by category, such as a judgment model or a forge CLI, and give a fallback. `git` is the only hard dependency.
- **Runtimes.** Scripts use the standard library only, with no `package.json`, no lockfile and no install step. A skill whose scripts need third-party packages or external CLIs may opt in, and then it must (1) declare them in the frontmatter `compatibility` field in plain words, such as "Requires Python 3 with Pillow, numpy and OpenCV; the ffmpeg CLI is optional"; (2) ship a `requirements.txt` (Python) or the equivalent manifest next to the scripts, with no lockfile and no install step run by the skill itself; (3) say in `SKILL.md` what an agent does when the dependencies are missing, either install them when the environment allows or follow a documented manual procedure; and (4) still give every script's output a schema in `references/schemas/`, so the output can be produced by hand. Harnesses differ in what is installed, so a dependency must be visible before install, and the skill must degrade instead of break. The lint checks (1), (4) through its script-schema rule, and the lockfile ban: a manifest listed in `dependencyManifests` in `scripts/lint-rules.json` fails without a non-empty `compatibility`, and a file in `lockfiles` always fails. It cannot judge (3), so review checks it. `package.json` stays banned in skills, because a Node install writes `node_modules` and a lockfile beside the scripts and runs install-time scripts, so the opt-in covers only manifests that declare without installing. The `playbook` skill is exempt through `scriptSchemaExempt` in `scripts/lint-rules.json`, because nothing writes its output by hand: its `--json` only prints what its text prints.
- **Links.** The only external URL a skill may carry is the spec. Examples live in `references/`, and every relative link stays inside its own skill folder.
- **Time.** Prose carries no time-relative words and no absolute dates. Words like `currently`, `latest` and `recently` go stale. Dates belong in data files.
- **Reasons.** Every rule states why it exists. A rule with its reason still generalizes after the tools change.
- **Identity.** No person, company, domain or private path appears anywhere, except the authorship fields in the install manifests and `LICENSE`, which must name the author, and a third-party license in a `NOTICE` or a third-party install slug, which must name its holder. Skills work for any user at any company.

## Claude Code-only plugins

A plugin named `claudecode-<name>` is built for Claude Code alone, as mods and hooks. The Durability rules keep skills portable, and such a plugin has nothing to port, so the lint skips the rules in `claudeOnlyExempt` for it, and it may name what Claude Code offers and the services it calls. Identity rules still apply. The prefix is the one marker, so a reader sees the harness in the install command, and the lint enforces it: a plugin that ships hooks, in `hooks/hooks.json` or under `hooks` in `plugin.json`, must carry it, because only Claude Code reads a plugin's hooks. Claude Code reserves the `claude-` prefix for its vendor's own plugins, hence `claudecode-`.

The skills CLI always searches each listed plugin's `skills/` folder and skips only internal skills, so a `SKILL.md` inside a `claudecode-` plugin either hides from it or says up front which harness it needs. It sets `metadata.internal: true`, or it sets a `compatibility` that names Claude Code (such as `Requires Claude Code`) and a `description` that starts with `Claude Code only:`. An unmarked skill would install into harnesses that can't run it, and the lint fails it.

## Public content

This repo is public. A plugin for building a replica of another product carries only the project's own work: no official marks of that product, no look measured from it, and no image, audio or video of it. Measured values and captures belong in a private repo, because a published measured look is the original's trade dress, and names make the repo findable. The lint checks every file the repo ships, skills included. `official-mark` fails on the marks listed in `scripts/lint-rules.json` and on a claim that a value came from an official render or screenshot. `media-file` fails on any image, audio or video file outside the paths in `media.allow`, which lists only the original glyphs of `pocket-deck-kit`. The patterns use character classes, so the lint file spells no mark out.

## Formatting

Prettier formats every Markdown file, with `proseWrap: never`, so each paragraph and list item is one line. A diff then shows the sentence that changed instead of a reflowed block, and each reader's editor wraps it to its own width. Run `npm install` once, then `npm run format` before you commit. CI runs `npm run format:check` and fails on any file Prettier would change. Prettier is a dev dependency of the repo only: the Runtimes rule still holds for the skills, which ship no `package.json`. `scripts/lint-fixtures/` is excluded, because each fixture holds the exact Markdown its test expects.

## Lint

`scripts/lint.mjs` enforces every rule above that a machine can check. The denylists live in `scripts/lint-rules.json`, so they change without code edits. That file is public, so it holds only generic patterns, such as home paths. Names of real people, employers and private packages go in a JSON file outside the repo, shaped `{"patterns": ["regex", ...]}`. Set `STANDARDS_LINT_PRIVATE_DENYLIST` to its path, and the lint adds those patterns to `org-term`. A path it can't read fails the lint instead of passing silently. Standards that the `standards` skill generates for one repo (frontmatter `metadata` holds `generator: standards`) skip the rules in `generatedStandardsExempt`, because they describe that repo and may name the services it runs on. Their blockquoted lines also skip the rules in `generatedQuoteExempt`, because those quote reviewers word for word. A link target is checked even when it holds a space; only a `{{ }}` template placeholder is skipped.

```sh
node scripts/lint.mjs                 # this repo
node scripts/lint.mjs path/to/folder  # any folder of skills, such as generated standards
node --test 'scripts/*.test.mjs'     # the lint's own tests
node --test 'plugins/standards/tests/*.test.mjs'  # the standards scripts
node --test 'plugins/playbook/tests/*.test.mjs'  # the playbook CLI
node --test 'plugins/reference-craft/tests/*.test.mjs'  # the reference-craft scripts
node --test 'plugins/ping/tests/*.test.mjs'  # ping
node --test 'plugins/orca/tests/*.test.mjs'  # orca
node --test 'plugins/claudecode-styles/tests/*.test.mjs'  # claudecode-styles
node --test 'plugins/youtube/tests/*.test.mjs'  # youtube
```

Errors print as `file:line rule message`, and the lint exits non-zero when it finds any. Every check has a violating fixture in `scripts/lint-fixtures/`, and `scripts/lint.test.mjs` proves each fixture fails its rule and the clean fixture passes. Add a fixture and a test with every check you add.

`plugins/standards/tests/routing.json` is the input for the routing check. After any change to the standards `SKILL.md`, give a fresh agent only that `SKILL.md` and the file's `context`, one request at a time, and score it as `how_to_score` says. It must route every case, because a router that sends a request to the wrong command fails before any rule runs. `routing.test.mjs` checks only that each case names a command `SKILL.md` lists; the agent run is the check itself.

Run `node scripts/test-harnesses.mjs` before each release. It runs the skills in every installed harness, which needs each harness's login, so CI can't run it. Set `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) first, so claude takes its login from the environment and no copy lands on disk. The claude run is offered only the skill and file-read tools, with no permission check bypassed. The other harnesses' logins are copied into one owner-only temp folder that the script removes on exit, on an error, on an interrupt and when the terminal closes. A watchdog kills each harness at its timeout and whenever the script itself dies.

CI runs the lint and its tests on every push, every pull request and once a month, so rot shows even when nobody pushes. Pin each action by full commit SHA.

Prune's probe agents keep permission checks bypassed. This is a recorded decline, not an oversight: they must edit files and run the target repo's own toolchain, which no narrow tool list allows. Each run gets a disposable worktree and an allowlisted environment, but nothing stops a full-path read of a file under the user's home. Prune untrusted repos only inside a VM or a container. `references/prune.md` in the standards skill gives the details.
