import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRows, checksAt, normalize, observe, prRefs, toCsv } from '../skills/ping/scripts/pinger-table.mjs';

const iso = (h) => new Date(Date.UTC(2026, 11, 7, h, 0, 0)).toISOString();
const ts = (h) => String(Date.UTC(2026, 11, 7, h, 0, 0) / 1000);

const raw = (nodes, runs) => ({
  data: { repository: { pullRequest: {
    number: 1, title: 'Add, a "thing"', createdAt: iso(10), isDraft: false, state: 'OPEN', baseRefName: 'main', headRefName: 'feat',
    author: { __typename: 'User', login: 'me' },
    commits: { nodes: [{ commit: { oid: 'a', committedDate: iso(10), checkSuites: { nodes: [{ checkRuns: { nodes: runs } }] } } }, { commit: { oid: 'b', committedDate: iso(15), checkSuites: { nodes: [{ checkRuns: { nodes: [{ name: 'pipeline', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: iso(15), completedAt: iso(17) }] } }] } } }] },
    timelineItems: { pageInfo: { hasNextPage: false }, nodes },
  } } },
});

const nodes = [
  { __typename: 'PullRequestCommit', commit: { oid: 'a', committedDate: iso(10) } },
  { __typename: 'PullRequestReview', submittedAt: iso(14), state: 'APPROVED', author: { __typename: 'User', login: 'rev' } },
  { __typename: 'PullRequestReview', submittedAt: iso(14), state: 'COMMENTED', author: { __typename: 'Bot', login: 'robot' } },
  { __typename: 'ReviewDismissedEvent', createdAt: iso(16), previousReviewState: 'APPROVED', review: { author: { login: 'rev' } } },
  { __typename: 'PullRequestCommit', commit: { oid: 'b', committedDate: iso(15) } },
];
const runs = [{ name: 'pipeline', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: iso(10), completedAt: iso(11) }];

const asks = [
  { ts: ts(12), text: 'a <https://github.com/o/r/pull/1|#1>: thing', replyCount: 2, scripted: true },
  { ts: ts(18), threadTs: ts(12), text: 'needs a re-approval <https://github.com/o/r/pull/1>', replyCount: 0 },
];
const threads = [{ ts: ts(12), replies: [{ u: 'me', self: true, hand: true, t: 'poke' }, { u: 'rev', t: 'gtg' }] }];

test('prRefs lists each pull request once, in order', () => {
  assert.deepEqual(prRefs('<https://github.com/o/r/pull/2> <https://github.com/o/r/pull/1> https://github.com/o/r/pull/2'), ['o/r#2', 'o/r#1']);
});

test('buildRows joins asks, thread replies and the pull request timeline', () => {
  const models = { 'o/r#1': normalize(raw(nodes, runs)) };
  const rows = buildRows({ asks, threads, models, repos: ['o/r'], tz: 'UTC', required: { 'o/r': ['pipeline'] } });
  assert.equal(rows.length, 2);
  const [first, second] = rows;
  assert.equal(first.green_at_ask, false);
  assert.equal(first.failing_at_ask, 'pipeline');
  assert.equal(first.shape, 'single');
  assert.equal(first.first_approval_min, 120);
  assert.equal(first.answered_by, 'rev');
  assert.equal(first.hand_typed_in_thread, 1);
  assert.equal(rows[1].green_at_ask, true);
  assert.equal(first.thread_repliers, 'rev');
  assert.equal(second.ask_index, 2);
  assert.equal(second.nudge_gap_h, 6);
  assert.equal(second.change_since_prev_ask, true);
  assert.equal(second.double_toplevel, false);
  assert.equal(second.asks_total_for_pr, 2);
  assert.equal(second.asks_per_approval, 2);
});

test('observe reports red-check asks, nudges and the re-ask after a dismissed approval', () => {
  const models = { 'o/r#1': normalize(raw(nodes, runs)) };
  const rows = buildRows({ asks, threads, models, repos: ['o/r'], tz: 'UTC', required: { 'o/r': ['pipeline'] } });
  const obs = observe(rows, models);
  assert.equal(obs.redCheckAsks.failing, 1);
  assert.equal(obs.nudges.count, 1);
  assert.equal(obs.dismissedApprovals.count, 1);
  assert.equal(obs.dismissedApprovals.items[0].reask_gap_h, 2);
});

test('toCsv quotes commas and quotes', () => {
  const models = { 'o/r#1': normalize(raw(nodes, runs)) };
  const csv = toCsv(buildRows({ asks, threads, models, repos: ['o/r'], tz: 'UTC' }));
  assert.match(csv, /"Add, a ""thing"""/);
  assert.equal(csv.trim().split('\n').length, 3);
});

test('checksAt ignores a failed run that was rerun to green and counts a queued required check as pending', () => {
  const run = (name, conclusion, start, end) => ({ name, status: 'COMPLETED', conclusion, startedAt: start && iso(start), completedAt: end && iso(end) });
  const pr = normalize(raw(nodes, [run('pipeline', 'FAILURE', 10, 11), run('pipeline', 'SUCCESS', 11, 12), run('tag-build', null, null, null)]));
  assert.equal(checksAt(pr, Date.parse(iso(14)), ['pipeline', 'tag-build']).state, 'pending');
  assert.equal(checksAt(pr, Date.parse(iso(14)), ['pipeline']).state, 'green');
});

test('checksAt ignores a required context that never ran as a check on this pull request', () => {
  const pr = normalize(raw(nodes, [{ name: 'pipeline', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: iso(10), completedAt: iso(11) }]));
  assert.equal(checksAt(pr, Date.parse(iso(14)), ['pipeline', 'UI Review']).state, 'green');
});
