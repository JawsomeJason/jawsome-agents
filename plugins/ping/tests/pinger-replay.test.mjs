import assert from 'node:assert/strict';
import test from 'node:test';
import { batchAt, classifyAsks, ownMessagesAt, replayConfig, requestsAt, reviewsAt, summarize, toCsv, windowStarts } from '../skills/ping/scripts/pinger-replay.mjs';

const H = 3600000;
const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
const ts = (h) => String((T0 + h * H) / 1000);

const model = (over = {}) => ({
  number: 1, title: 'Add a thing', author: 'me', createdAt: T0 - H, base: 'main', head: 'feat', state: 'OPEN',
  commits: [], threads: [], events: [{ t: T0 - H, type: 'commit' }], ...over,
});

const config = {
  channel: 'C1', user: 'U1', repos: ['o/r'], timezone: 'UTC',
  hours: { start: '00:00', end: '23:59', weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] },
};

const url = (n) => `https://github.com/o/r/pull/${n}`;

test('reviewsAt keeps a review live until the event that dismissed it', () => {
  const m = model({ events: [
    { t: T0, type: 'review', state: 'DISMISSED', login: 'rev', bot: false },
    { t: T0 + 2 * H, type: 'dismissed', previous: 'APPROVED', login: 'rev' },
  ] });
  assert.equal(reviewsAt(m, T0 + H)[0].state, 'APPROVED');
  assert.equal(reviewsAt(m, T0 + 3 * H)[0].state, 'DISMISSED');
  assert.equal(reviewsAt(m, T0 - 1).length, 0);
});

test('requestsAt drops a user request once that user has reviewed', () => {
  const m = model({ events: [
    { t: T0, type: 'requested', slug: 'ui' },
    { t: T0, type: 'requested', login: 'rev' },
    { t: T0 + H, type: 'review', state: 'COMMENTED', login: 'rev' },
  ] });
  assert.deepEqual(requestsAt(m, T0 + 2 * H), [{ login: undefined, slug: 'ui' }]);
});

test('batchAt keeps only the open, non-draft pull requests of the author and links stack parents', () => {
  const models = {
    'o/r#1': model(),
    'o/r#2': model({ number: 2, head: 'child', base: 'feat' }),
    'o/r#3': model({ number: 3, author: 'someone' }),
    'o/r#4': model({ number: 4, events: [{ t: T0 - H, type: 'commit' }, { t: T0 + H, type: 'ready' }] }),
  };
  const batch = batchAt(models, T0, 'me', {}, 'https://example.test');
  assert.deepEqual(batch.map((p) => p.number), [1, 2]);
  assert.equal(batch[1].parent, 1);
});

test('ownMessagesAt holds only the user messages sent before the moment, with a stub root for an outside thread', () => {
  const asks = [
    { ts: ts(-3), text: `a ${url(1)}` },
    { ts: ts(-2), threadTs: ts(-9), text: `b ${url(2)}` },
    { ts: ts(1), text: `later ${url(3)}` },
  ];
  const [roots] = Object.values(ownMessagesAt(asks, T0, config));
  assert.equal(roots.length, 2);
  assert.equal(roots.find((r) => r.ts === ts(-9)).replies[0].text, `b ${url(2)}`);
});

test('classifyAsks sorts each outcome and reports the script-only pull requests', () => {
  const models = {
    'o/r#1': model(),
    'o/r#2': model({ number: 2, head: 'never', createdAt: T0 }),
    'o/r#3': model({ number: 3, head: 'wip', events: [{ t: T0 - H, type: 'commit' }, { t: T0 + H, type: 'ready' }] }),
    'o/r#4': model({ number: 4, head: 'red', commits: [{ t: T0 - H, runs: [{ name: 'pipeline', startedAt: new Date(T0 - H).toISOString(), completedAt: new Date(T0 - H / 2).toISOString(), conclusion: 'FAILURE' }] }] }),
  };
  const asks = [{ ts: ts(0), text: `${url(1)} ${url(3)} ${url(4)}` }];
  const res = classifyAsks({ asks, models, config, login: 'me', required: { 'o/r': ['pipeline'] }, repos: ['o/r'] });
  const by = Object.fromEntries(res.userRows.map((r) => [r.pr, r]));
  assert.equal(by['o/r#1'].outcome, 'script sends');
  assert.equal(by['o/r#1'].reason, 'post');
  assert.equal(by['o/r#3'].outcome, 'not in plan');
  assert.match(by['o/r#3'].reason, /draft/);
  assert.equal(by['o/r#4'].outcome, 'script skips');
  assert.equal(by['o/r#4'].reason, 'required checks failing');
  assert.deepEqual(res.extras.map((e) => [e.pr, e.askedLater]), [['o/r#2', false]]);
  const sum = summarize(res);
  assert.equal(sum.scriptOnlyNeverAsked, 1);
  assert.equal(sum.userSentByOutcome['script skips'], 1);
});

test('a script-only pull request the user asked for later keeps its lag', () => {
  const models = { 'o/r#1': model(), 'o/r#2': model({ number: 2, head: 'other', createdAt: T0 }) };
  const asks = [{ ts: ts(0), text: url(1) }, { ts: ts(5), text: url(2) }];
  const res = classifyAsks({ asks, models, config, login: 'me', required: {}, repos: ['o/r'] });
  const late = res.extras.find((e) => e.pr === 'o/r#2');
  assert.equal(late.askedLater, true);
  assert.equal(late.lag_h, 5);
});

test('replayConfig gives each layout group a subteam id and toCsv quotes cells', () => {
  const c = replayConfig({ ...config, layouts: { C1: { groups: [{ team: 'o/a', mention: 'x' }, { team: 'o/b', subteam: 'SREAL' }] } } });
  assert.deepEqual(c.layouts.C1.groups.map((g) => g.subteam), ['SGROUP0', 'SREAL']);
  assert.equal(toCsv([{ pr: 'a,b' }], ['pr']), 'pr\n"a,b"\n');
});

test('a pull request opened before the record began is flagged and left out of the script-only count', () => {
  const models = { 'o/r#1': model(), 'o/r#2': model({ number: 2, head: 'old', createdAt: T0 - 90 * 24 * H }) };
  const asks = [{ ts: ts(0), text: url(1) }];
  const res = classifyAsks({ asks, models, config, login: 'me', required: {}, repos: ['o/r'] });
  assert.equal(res.extras[0].predatesRecord, true);
  assert.equal(summarize(res).scriptOnlyEpisodes, 0);
  assert.equal(summarize(res).scriptOnlyPredatesRecord, 1);
});

test('windowStarts splits the record at gaps of more than 30 days', () => {
  const startOf = windowStarts([T0, T0 + H, T0 + 60 * 24 * H, T0 + 60 * 24 * H + H]);
  assert.equal(startOf(T0 + H), T0);
  assert.equal(startOf(T0 + 60 * 24 * H + H), T0 + 60 * 24 * H);
});
