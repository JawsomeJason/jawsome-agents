#!/usr/bin/env node
// Writes the user's standing rules into one Orca bot's memory, once.
// Usage: setup.mjs [<bot-name>] [--dry-run]
// No name: the current folder must be a bot home. ORCA_BOTS_DIR overrides ~/.orca/bots (tests use it).
// The rules come from the JSON file ORCA_BOT_RULES names (default ~/.config/orca-bot/rules.json), shaped by references/schemas/rules.schema.json.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const die = (msg) => {
  console.error(`orca-bot setup: ${msg}`);
  process.exit(1);
};

const rulesFile =
  process.env.ORCA_BOT_RULES ||
  path.join(os.homedir(), ".config/orca-bot/rules.json");
let RULES;
try {
  // covered: every pattern matches a line that already states the rule. stale: every pattern matches a line on the same subject that does not, so it is replaced.
  RULES = JSON.parse(fs.readFileSync(rulesFile, "utf8")).map((r) => ({
    ...r,
    covered: (l) => r.covered.every((p) => new RegExp(p, "i").test(l)),
    stale: (l) => r.stale.every((p) => new RegExp(p, "i").test(l)),
  }));
} catch (e) {
  die(`cannot read the rules file ${rulesFile}: ${e.message}`);
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const [name] = args.filter((a) => !a.startsWith("--"));

let home = process.cwd();
if (name) {
  if (!/^[\w.-]+$/.test(name) || name === "." || name === "..")
    die(`bad bot name "${name}"`);
  home = path.join(
    process.env.ORCA_BOTS_DIR || path.join(os.homedir(), ".orca/bots"),
    name,
  );
}
// The bot home's memory index; its name is the bot home contract.
const INDEX = ["MEMORY", "md"].join(".");
const memoryFile = path.join(home, INDEX);
if (!fs.existsSync(path.join(home, "SOUL.md")) || !fs.existsSync(memoryFile)) {
  die(
    `${home} is not a bot home (no SOUL.md and ${INDEX}); run it from the bot's folder or pass its name`,
  );
}

// forget wants the display name from bot.json ("Dependency updates"), not the folder name.
const botFile = path.join(home, "bot.json");
let botName = path.basename(home);
try {
  botName = JSON.parse(fs.readFileSync(botFile, "utf8")).name || botName;
} catch (e) {
  if (e.code !== "ENOENT") die(`cannot read ${botFile}: ${e.message}`);
}
const orca = process.env.ORCA_CLI_COMMAND || "orca";
const today = new Date().toLocaleDateString("sv");
const read = () => fs.readFileSync(memoryFile, "utf8");
const facts = () =>
  read()
    .split("\n")
    .filter((l) => l.startsWith("- "));

for (const rule of RULES) {
  const lines = facts();
  if (lines.some(rule.covered)) {
    console.log(`${rule.topic}: already covered`);
    continue;
  }
  const old = lines.filter(
    (l) => rule.stale(l) && !RULES.some((r) => r.covered(l)),
  );
  if (dryRun) {
    console.log(
      `${rule.topic}: would ${old.length ? `replace ${old.length} line(s) and ` : ""}add`,
    );
    continue;
  }
  // forget is the only way to remove a line: one edited out by hand comes back.
  for (const l of old) {
    execFileSync(
      orca,
      ["bot", "memory", "forget", "--fact", l, "--bot", botName],
      { stdio: "inherit" },
    );
    if (facts().includes(l))
      die(`orca did not remove the old ${rule.topic} line; nothing was added`);
  }

  const text = read();
  const rows = text.split("\n");
  const first = rows.findIndex((l) => l.startsWith("- "));
  rows.splice(
    first === -1 ? rows.length - (text.endsWith("\n") ? 1 : 0) : first,
    0,
    `- ${today} ${rule.line}`,
  );
  fs.writeFileSync(
    memoryFile,
    rows.join("\n") + (rows.at(-1) === "" ? "" : "\n"),
  );

  const noteFile = path.join(home, "memory", `${rule.topic}.md`);
  fs.mkdirSync(path.dirname(noteFile), { recursive: true });
  const kept = fs.existsSync(noteFile);
  if (!kept) fs.writeFileSync(noteFile, rule.note);
  console.log(
    `${rule.topic}: ${old.length ? "replaced" : "added"}${kept ? " (kept existing memory/" + rule.topic + ".md)" : ""}`,
  );
}
