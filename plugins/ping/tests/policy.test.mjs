import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPlan, preview } from '../skills/ping/scripts/ping.mjs';

const config = { channel: 'C1', user: 'UME', repos: ['org/web'], reviewers: { alice: 'UA' }, timezone: 'America/New_York' };
const NOW = new Date('2030-01-15T15:00:00Z');
const pr = (n, o = {}) => ({
  repo: 'org/web', number: n, title: `Title ${n}`, url: `https://git.example/org/web/pull/${n}`, branch: `feat/${n}`, baseBranch: 'main',
  state: 'OPEN', isDraft: false, author: 'me', reviewRequests: [], reviews: [], latestReviews: [], commits: [{ date: '2030-01-10T00:00:00Z' }], threads: [], checks: [], ...o,
});
const link = (n) => `<https://git.example/org/web/pull/${n}|#${n}>`;
const plan = (prs, history = [], c = config) => buildPlan({ prs, history, config: c, now: NOW });
const first = (p) => p.actions[0];

test('already approved means the review decision is approved, not that someone approved, unless the repo has no review rule', () => {
  const human = { author: 'alice', state: 'APPROVED', submittedAt: '2030-01-14T00:00:00Z' };
  assert.equal(first(plan([pr(1, { latestReviews: [human], reviewDecision: 'REVIEW_REQUIRED' })])).kind, 'send');
  assert.equal(first(plan([pr(1, { latestReviews: [human], reviewDecision: null })])).reason, 'already approved');
  assert.equal(first(plan([pr(1, { latestReviews: [{ ...human, bot: true }], reviewDecision: null })])).kind, 'send');
  assert.equal(first(plan([pr(1, { reviewDecision: 'APPROVED' })])).reason, 'already approved');
});

test('pending checks do not block an ask, and only a failed required check does', () => {
  assert.equal(first(plan([pr(1, { checks: [{ name: 'build', bucket: 'pending' }] })])).kind, 'send');
  assert.equal(first(plan([pr(1, { checks: [{ name: 'build', bucket: 'pass' }, { name: 'lint', bucket: 'fail' }] })])).reason, 'required checks failing');
});

test('an unresolved review thread opened by a bot blocks, and a resolved or human one does not', () => {
  const thread = (o) => [{ resolved: false, lastAuthor: 'robot', bot: true, ...o }];
  assert.equal(first(plan([pr(1, { threads: thread({}) })])).reason, 'unresolved bot review thread');
  assert.equal(first(plan([pr(1, { threads: thread({ resolved: true }) })])).kind, 'send');
  assert.equal(first(plan([pr(1, { threads: thread({ bot: false, lastAuthor: 'alice' }) })])).kind, 'send');
});

test('a merge conflict still blocks', () => {
  assert.equal(first(plan([pr(1, { conflicting: true })])).reason, 'merge conflicts');
});

test('a dependency-bot pull request is asked for in the same format and grouped with the others', () => {
  const bump = pr(2, { author: 'dependabot', title: 'chore(deps): bump lodash from 1.0.0 to 1.0.1', branch: 'dependabot/npm/lodash' });
  const p = plan([pr(1), bump]);
  assert.equal(p.actions.length, 1);
  assert.equal(first(p).args.message, `- ${link(1)}: Title 1\n- ${link(2)}: Bump lodash from 1.0.0 to 1.0.1`);
  assert.equal(first(plan([bump])).args.message, `${link(2)}: Bump lodash from 1.0.0 to 1.0.1`);
});

test('a pull request ready before readySince and never asked is listed for an owner, not posted', () => {
  const cold = { ...config, readySince: '2030-01-10' };
  const old = pr(1, { readyAt: '2030-01-05T00:00:00Z' });
  const p = plan([old, pr(2, { readyAt: '2030-01-12T00:00:00Z' })], [], cold);
  assert.deepEqual(p.actions.map((a) => a.kind), ['needs-owner', 'send']);
  assert.equal(p.actions[0].pr, 'org/web#1');
  assert.equal(p.actions[0].channel_id, 'C1');
  assert.equal(p.actions[0].reason, 'ready before 2030-01-10 and never asked');
  assert.equal(p.actions[1].pr.toString(), 'org/web#2');
  assert.match(preview(p), /needs-owner {2}org\/web#1: ready before 2030-01-10/);
});

test('readySince leaves asked pull requests alone and does nothing when it is not set', () => {
  const cold = { ...config, readySince: '2030-01-10' };
  const old = pr(1, { readyAt: '2030-01-05T00:00:00Z' });
  const history = [{ ts: String(Date.parse('2030-01-15T14:00:00Z') / 1000), user: 'UME', text: `${link(1)}: Title 1` }];
  assert.equal(first(plan([old], history, cold)).kind, 'skip');
  assert.equal(first(plan([old])).kind, 'send');
  assert.equal(first(plan([pr(1)], [], cold)).kind, 'send');
});

const CODEOWNERS = '*\n/packages/*/package.json @org/ui\npackages/eslint/ @org/ui-sme\n*.md\n';
const owners = { requireCodeOwner: true, codeOwners: CODEOWNERS, members: { ui: ['alice'], 'ui-sme': ['sam'] } };
const approved = (author) => ({ author, state: 'APPROVED', submittedAt: '2030-01-14T00:00:00Z' });

test('last matching CODEOWNERS line decides each file, and only team owners count', async () => {
  const { ownerTeams } = await import('../skills/ping/scripts/ping.mjs');
  assert.deepEqual(ownerTeams(CODEOWNERS, ['packages/a/package.json', 'packages/a/CHANGELOG.md', 'x.js']), ['ui']);
  assert.deepEqual(ownerTeams(CODEOWNERS, ['packages/eslint/package.json', 'packages/eslint/CHANGELOG.md']), ['ui-sme']);
});

test('an approved but blocked pull request still needs an owner-team member to approve, and is asked in that team group', async () => {
  const { ownerGaps } = await import('../skills/ping/scripts/ping.mjs');
  const base = { author: 'me', mergeStateStatus: 'BLOCKED', files: ['packages/a/package.json', 'packages/eslint/package.json'], latestReviews: [approved('alice')] };
  assert.deepEqual(ownerGaps(base, owners), ['ui-sme']);
  assert.deepEqual(ownerGaps({ ...base, latestReviews: [approved('alice'), approved('sam')] }, owners), []);
  assert.deepEqual(ownerGaps({ ...base, mergeStateStatus: 'CLEAN' }, owners), []);
  assert.deepEqual(ownerGaps({ ...base, mergeStateStatus: 'BEHIND' }, owners), ['ui-sme']);
  assert.deepEqual(ownerGaps(base, { ...owners, requireCodeOwner: false }), []);
  const layout = { ...config, layouts: { C1: { groups: [{ team: 'org/ui' }, { team: 'org/ui-sme', subteam: 'S1' }] } } };
  const p = plan([pr(1, { author: 'releases', reviewDecision: 'APPROVED', latestReviews: [approved('alice')], ownerGaps: ['ui-sme'] })], [], layout);
  assert.equal(first(p).kind, 'send');
  assert.match(first(p).args.message, /Needs <!subteam\^S1>/);
  assert.equal(first(plan([pr(1, { reviewDecision: 'APPROVED', ownerGaps: [] })])).reason, 'already approved');
});

test('a pull request passed by reference that someone else authored is asked for like one of mine', () => {
  const version = pr(3, { author: 'release-bot', title: 'Version Packages', branch: 'changeset-release/main' });
  assert.equal(first(plan([version])).args.message, `${link(3)}: Version Packages`);
});

test('a CODEOWNERS pattern ending in a star matches direct children only', async () => {
  const { ownerTeams } = await import('../skills/ping/scripts/ping.mjs');
  assert.deepEqual(ownerTeams('docs/* @org/ui', ['docs/a.md']), ['ui']);
  assert.deepEqual(ownerTeams('docs/* @org/ui', ['docs/b/a.md']), []);
});
