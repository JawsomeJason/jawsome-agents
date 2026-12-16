// Run: node --test plugins/orca/skills/orca-bot/scripts/setup.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const INDEX = ["MEMORY", "md"].join(".");
const SETUP = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "setup.mjs",
);
const RULES = [
  {
    topic: "vcs",
    line: "Use the `forge` CLI with the personal token, never the forge connector.",
    note: "# Forge\n\nUse `forge`.\n",
    covered: ["\\bforge\\b", "personal token", "connector"],
    stale: ["\\bforge\\b", "forge connector"],
  },
  {
    topic: "connectors",
    line: "If `orca bot connectors` shows a service as not connected, use the session MCP server found with ToolSearch.",
    note: "# Connectors\n\nUse the MCP server.\n",
    covered: ["orca bot connectors", "MCP server", "ToolSearch"],
    stale: ["bot connectors?", "MCP"],
  },
];
const REFERENCE =
  "- 2026-12-16 Use the `forge` CLI with the personal token, never the forge connector.";

function bot(memory) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "orca-bot-"));
  fs.mkdirSync(path.join(root, "b"));
  fs.writeFileSync(path.join(root, "b/SOUL.md"), "soul\n");
  fs.writeFileSync(path.join(root, `b/${INDEX}`), memory);
  fs.writeFileSync(path.join(root, "rules.json"), JSON.stringify(RULES));
  // Stand-in for `orca bot memory forget --fact <line>`: drops that line from the memory index.
  const stub = path.join(root, "orca");
  fs.writeFileSync(
    stub,
    `#!/usr/bin/env node
const fs = require('node:fs');
const f = process.argv[process.argv.indexOf('--fact') + 1];
const m = ${JSON.stringify(path.join(root, `b/${INDEX}`))};
fs.writeFileSync(m, fs.readFileSync(m, 'utf8').split('\\n').filter((l) => l !== f).join('\\n'));
`,
    { mode: 0o755 },
  );
  const run = (...a) =>
    execFileSync("node", [SETUP, ...a], {
      env: {
        ...process.env,
        ORCA_BOTS_DIR: root,
        ORCA_CLI_COMMAND: stub,
        ORCA_BOT_RULES: path.join(root, "rules.json"),
      },
      encoding: "utf8",
    });
  return {
    run,
    mem: () => fs.readFileSync(path.join(root, `b/${INDEX}`), "utf8"),
    root,
  };
}

const HEADER = "# Memory\n\nOne line per fact, newest first.\n";

test("adds both rules to a bare bot, then a rerun adds nothing", () => {
  const b = bot(HEADER);
  assert.match(b.run("b"), /vcs: added\ncon/);
  const after = b.mem();
  assert.equal(after.split("\n").filter((l) => l.startsWith("- ")).length, 2);
  assert.ok(fs.existsSync(path.join(b.root, "b/memory/vcs.md")));
  assert.match(b.run("b"), /vcs: already covered\nconnectors: already covered/);
  assert.equal(b.mem(), after);
});

test("a line that states the rule counts as covered", () => {
  const b = bot(`${HEADER}${REFERENCE}\n`);
  assert.match(b.run("b"), /vcs: already covered\nconnectors: added/);
  assert.ok(!fs.existsSync(path.join(b.root, "b/memory/vcs.md")));
});

test("a partial line is forgotten and replaced", () => {
  const b = bot(`${HEADER}- 2026-01-01 Never use the forge connector.\n`);
  assert.match(b.run("b"), /vcs: replaced/);
  assert.ok(!b.mem().includes("Never use the forge connector"));
  assert.match(b.mem(), /personal token/);
});

test("refuses a folder that is not a bot home", () => {
  const b = bot(HEADER);
  assert.throws(() => b.run("nope"), /not a bot home/);
});

test("a missing rules file fails with its path", () => {
  const b = bot(HEADER);
  fs.rmSync(path.join(b.root, "rules.json"));
  assert.throws(() => b.run("b"), /cannot read the rules file/);
});
