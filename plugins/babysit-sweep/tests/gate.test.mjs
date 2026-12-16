import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const GATE = new URL("../skills/babysit-sweep/scripts/gate.mjs", import.meta.url).pathname;

// A fake gh that logs each call and either reports a low budget or a rate-limit error.
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, "call\\n");
if (process.env.FAKE_MODE === "limit") { console.error("GraphQL: API rate limit already exceeded"); process.exit(1); }
console.log(JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: [] }, rateLimit: { cost: 1, remaining: 10, resetAt: "2000-01-01T01:00:00Z" } } }));
`);
  chmodSync(gh, 0o755);
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ repos: ["example-org/web"] }));
  const state = join(dir, "state");
  spawnSync("mkdir", [state]);
  writeFileSync(join(state, "snapshot.json"), '{"old":true}');
  writeFileSync(join(state, "actions.json"), "[]");
  const run = (mode) => spawnSync("node", [GATE, "--config", config, "--dir", state], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_MODE: mode } });
  const calls = () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").length;
  return { run, calls, state };
}

test("under the budget floor the gate makes no read after the listing, keeps its files and exits 1", () => {
  const { run, calls, state } = setup();
  const r = run("low");
  assert.equal(r.status, 1);
  assert.equal(calls(), 1);
  assert.match(r.stderr, /budget low: 10 points left, resets 2000-01-01T01:00:00Z/);
  assert.equal(readFileSync(join(state, "snapshot.json"), "utf8"), '{"old":true}');
});

test("a rate-limit error from the host is a quiet exit 1, never 2", () => {
  const { run, calls, state } = setup();
  const r = run("limit");
  assert.equal(r.status, 1);
  assert.equal(calls(), 1);
  assert.match(r.stderr, /rate limit/i);
  assert.equal(readFileSync(join(state, "snapshot.json"), "utf8"), '{"old":true}');
});
