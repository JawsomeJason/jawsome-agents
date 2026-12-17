import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkCommand } from '../skills/orca-mode/scripts/rules.mjs';

const SCRIPT = join(new URL('.', import.meta.url).pathname, '../skills/orca-mode/scripts/orca-mode.mjs');
const TABLE = { stopLine: 'green-draft', stopLineExempt: ['my-org/'] };
const rules = (command, config = TABLE, opts = {}) => checkCommand(command, config, { cwd: tmpdir(), role: 'worker', ...opts }).map((p) => p.rule);

test('stop line: refuses the draft-to-ready and merge calls agents ran on project-atl PRs', () => {
  assert.deepEqual(rules('gh pr ready 6683 --repo project-atl/frontend'), ['stop-line']);
  assert.deepEqual(rules('gh pr ready 1504 -R project-atl/web-sdks --undo'), ['stop-line']);
  assert.deepEqual(rules('gh pr merge 1446 -R project-atl/web-sdks --squash --match-head-commit abc'), ['stop-line']);
  assert.deepEqual(rules('gh api graphql -f query="mutation { markPullRequestReadyForReview(input: {}) { clientMutationId } }" -R project-atl/web-sdks'), ['stop-line']);
});

test('stop line: a PR opens as a draft, as worker.md said otherwise', () => {
  assert.deepEqual(rules('gh pr create --repo project-atl/web-sdks --base main --head fix/x --title t --body b'), ['stop-line']);
  assert.deepEqual(rules('gh pr create --draft --repo project-atl/web-sdks --base main --title t --body b'), []);
  assert.deepEqual(rules('gh pr create --help'), []);
});

test("stop line: the owner's own repos stay exempt, and raising the line lets the call through", () => {
  assert.deepEqual(rules('gh pr merge 6 --repo my-org/interview-kit --squash'), []);
  assert.deepEqual(rules('gh pr merge 6 --repo my-org-other/x --squash', { ...TABLE, stopLineExempt: ['my-org'] }), ['stop-line']);
  assert.deepEqual(rules('gh pr ready 6683 --repo project-atl/frontend', { ...TABLE, stopLine: 'ready' }), []);
  assert.deepEqual(rules('gh pr merge 6683 --repo project-atl/frontend', { ...TABLE, stopLine: 'ready' }), ['stop-line']);
});

test('stop line: a command with no readable repo is told to pass -R and shown the exempt prefixes', () => {
  const [problem] = checkCommand('gh pr merge 6 --squash', TABLE, { cwd: tmpdir(), role: 'worker' });
  assert.equal(problem.rule, 'stop-line');
  assert.match(problem.message, /Pass -R <owner\/repo> as a literal owner\/repo, not a shell variable.*my-org\//);
  const [viaVariable] = checkCommand('gh pr merge $N -R $R --squash', TABLE, { cwd: tmpdir(), role: 'worker' });
  assert.match(viaVariable.message, /not a shell variable/);
});

test('stop line trial: only the listed PRs pass, read from the number, a URL or -R', () => {
  const trial = { ...TABLE, stopLineTrial: ['project-atl/frontend#6813'] };
  assert.deepEqual(rules('gh pr merge 6813 -R project-atl/frontend --squash', trial), []);
  assert.deepEqual(rules('gh pr ready https://github.com/project-atl/frontend/pull/6813', trial), []);
  assert.deepEqual(rules('gh pr merge --squash 6813 --repo project-atl/frontend', trial), []);
  assert.deepEqual(rules('gh api -X PUT repos/project-atl/frontend/pulls/6813/merge', trial), []);
  assert.deepEqual(rules('gh api graphql -f query="mutation { mergePullRequest(input: {}) { clientMutationId } }" -f ref=repos/project-atl/frontend/pulls/6813', trial), ['stop-line']);
  assert.deepEqual(rules('gh pr merge 6814 -R project-atl/frontend', trial), ['stop-line']);
  assert.deepEqual(rules('gh pr merge 6813 -R project-atl/web-sdks', trial), ['stop-line']);
  assert.deepEqual(rules('gh pr merge -R project-atl/frontend --squash', trial), ['stop-line']);
  assert.deepEqual(rules('gh api graphql -f query="mutation { mergePullRequest(input: {}) { clientMutationId } }" -R project-atl/frontend', trial), ['stop-line']);
});

test("stop line: only the user's own session may override, never a worker or a bot", () => {
  const cmd = 'ORCA_STOP_LINE_OVERRIDE="merge em" gh pr merge 12 -R project-atl/web-sdks';
  assert.deepEqual(rules(cmd, TABLE, { role: 'coordinator' }), []);
  assert.deepEqual(rules(cmd, TABLE, { role: 'worker' }), ['stop-line']);
  assert.deepEqual(rules(cmd, TABLE, { role: 'coordinator', cwd: join(process.env.HOME, '.orca/bots/babysitter') }), ['stop-line']);
});

test('ci suite: refuses whole-suite runs, including the turbo run an agent made on web-sdks', () => {
  for (const cmd of ['pnpm test', 'yarn test', 'npm run test', 'pnpm -r test', 'pnpm --filter @x/y test', 'npx vitest run', 'npx nx run-many -t test', 'npx turbo run lint typecheck test --affected --continue', 'npx turbo run test --filter=@x/y'])
    assert.deepEqual(rules(cmd), ['ci-suite'], cmd);
});

test('ci suite: lets targeted tests and unrelated commands through', () => {
  for (const cmd of ['pnpm vitest run src/a.test.ts', 'yarn test -- src/x.test.tsx', 'npx vitest --changed', 'npx vitest --version', 'grep -i playwright package.json', 'pnpm lint'])
    assert.deepEqual(rules(cmd), [], cmd);
});

test('hook: denies a refused command from any session, with no Orca terminal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'team-rules-'));
  writeFileSync(join(dir, 'models.json'), JSON.stringify(TABLE));
  const r = spawnSync(process.execPath, [SCRIPT, 'hook'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'pnpm test' }, cwd: dir }),
    env: { ...process.env, ORCA_MODE_CONFIG: join(dir, 'models.json'), ORCA_TERMINAL_HANDLE: '' },
    encoding: 'utf8',
  });
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /\[ci-suite\]/);
});
