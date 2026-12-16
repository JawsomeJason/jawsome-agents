import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addWorkingMs, buildPlan, nudgeSlot, nudgeText, openingAtOrAfter, preview } from '../skills/ping/scripts/ping.mjs';

const config = {
  channel: 'C1',
  user: 'UME',
  repos: ['org/web'],
  reviewers: { alice: 'UA' },
  timezone: 'America/New_York',
  hours: { start: '08:30', end: '17:30', weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] },
};

// January is standard time in New York, so 13:30Z is 08:30. 2030-01-15 is a Tuesday.
const sec = (iso) => String(Date.parse(iso) / 1000);
const pr = (n, o = {}) => ({
  repo: 'org/web', number: n, title: `Title ${n}`, url: `https://git.example/org/web/pull/${n}`, branch: `feat/${n}`, baseBranch: 'main',
  state: 'OPEN', isDraft: false, author: 'me', reviewRequests: [], reviews: [], latestReviews: [], commits: [{ date: '2030-01-10T00:00:00Z' }], threads: [], checks: [], ...o,
});
const link = (n) => `<https://git.example/org/web/pull/${n}|#${n}>`;
const asked = (n, iso, root = {}) => [{ ts: sec(iso), user: 'UME', text: `${link(n)}: Title ${n}`, ...root }];
const run = (prs, history, iso, c = config) => buildPlan({ prs, history, config: c, now: new Date(iso) });
const first = (p) => p.actions[0];
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

test('working time skips nights and weekends', () => {
  assert.equal(iso(openingAtOrAfter(Date.parse('2030-01-19T15:00:00Z'), config)), '2030-01-21T13:30:00Z');
  assert.equal(iso(addWorkingMs(Date.parse('2030-01-18T21:00:00Z'), 4 * 3600000, config)), '2030-01-21T16:00:00Z');
  assert.equal(iso(addWorkingMs(Date.parse('2030-01-15T14:00:00Z'), 3600000, config)), '2030-01-15T15:00:00Z');
});

test('the nudge slot is 16:00 on the day the four hours end, else the next opening', () => {
  assert.equal(iso(nudgeSlot(Date.parse('2030-01-15T17:30:00Z'), config)), '2030-01-15T21:00:00Z');
  assert.equal(iso(nudgeSlot(Date.parse('2030-01-15T21:30:00Z'), config)), '2030-01-16T13:30:00Z');
  assert.equal(iso(nudgeSlot(Date.parse('2030-01-18T21:30:00Z'), config)), '2030-01-21T13:30:00Z');
});

test('an ask with no reaction waits, then is nudged in its thread at 16:00 the same day', () => {
  const h = asked(1, '2030-01-15T13:30:00Z');
  const early = first(run([pr(1)], h, '2030-01-15T20:59:00Z'));
  assert.equal(early.kind, 'skip');
  assert.equal(early.reason, 'asked, waiting for a reaction');
  const due = first(run([pr(1, { reviewRequests: [{ login: 'alice' }] })], h, '2030-01-15T21:00:00Z'));
  assert.equal(due.kind, 'send');
  assert.equal(due.args.thread_ts, h[0].ts);
  assert.equal(due.args.reply_broadcast, false);
  assert.equal(due.args.message, `<@UA>, ${link(1)} is still waiting for a review`);
});

test('an ask made in the afternoon is nudged at 16:00 the next working day', () => {
  const h = asked(1, '2030-01-15T19:00:00Z');
  assert.equal(first(run([pr(1)], h, '2030-01-16T20:59:00Z')).kind, 'skip');
  assert.equal(first(run([pr(1)], h, '2030-01-16T21:00:00Z')).kind, 'send');
});

test('when the four hours end after 16:00 the nudge waits for the next 08:30 opening', () => {
  const h = asked(1, '2030-01-15T17:30:00Z');
  assert.equal(first(run([pr(1)], h, '2030-01-15T21:30:00Z')).kind, 'skip');
  assert.equal(first(run([pr(1)], h, '2030-01-16T13:29:00Z')).kind, 'skip');
  assert.equal(first(run([pr(1)], h, '2030-01-16T13:30:00Z')).kind, 'send');
});

test('an ask made late on Friday is nudged on Monday', () => {
  const h = asked(1, '2030-01-18T21:00:00Z');
  assert.equal(first(run([pr(1)], h, '2030-01-21T20:59:00Z')).kind, 'skip');
  assert.equal(first(run([pr(1)], h, '2030-01-21T21:00:00Z')).kind, 'send');
});

test('a nudge due outside working hours is held', () => {
  const h = asked(1, '2030-01-15T13:30:00Z');
  assert.equal(first(run([pr(1)], h, '2030-01-16T03:00:00Z')).kind, 'hold');
});

test('a reaction, a reply or a review from someone else cancels the nudge', () => {
  const now = '2030-01-15T21:00:00Z';
  const base = asked(1, '2030-01-15T13:30:00Z');
  const reacted = [{ ...base[0], reactions: [{ name: 'eyes', users: ['UA'] }] }];
  assert.equal(first(run([pr(1)], reacted, now)).kind, 'skip');
  const counted = [{ ...base[0], reactions: [{ name: 'eyes', count: 1 }] }];
  assert.equal(first(run([pr(1)], counted, now)).kind, 'skip');
  const replied = [{ ...base[0], replies: [{ ts: sec('2030-01-15T14:00:00Z'), user: 'UA', text: 'on it' }] }];
  assert.equal(first(run([pr(1)], replied, now)).kind, 'skip');
  const review = pr(1, { reviews: [{ author: 'alice', state: 'COMMENTED', submittedAt: '2030-01-15T15:00:00Z' }] });
  assert.equal(first(run([review], base, now)).kind, 'skip');
});

test('the asker\'s own reaction, a bot review and a review before the ask do not cancel it', () => {
  const now = '2030-01-15T21:00:00Z';
  const own = [{ ...asked(1, '2030-01-15T13:30:00Z')[0], reactions: [{ name: 'eyes', users: ['UME'] }] }];
  assert.equal(first(run([pr(1)], own, now)).kind, 'send');
  const bot = pr(1, { reviews: [{ author: 'ci[bot]', bot: true, state: 'COMMENTED', submittedAt: '2030-01-15T15:00:00Z' }] });
  assert.equal(first(run([bot], asked(1, '2030-01-15T13:30:00Z'), now)).kind, 'send');
  const before = pr(1, { reviews: [{ author: 'alice', state: 'COMMENTED', submittedAt: '2030-01-14T15:00:00Z' }] });
  assert.equal(first(run([before], asked(1, '2030-01-15T13:30:00Z'), now)).kind, 'send');
});

test('a nudge needs the pull request to be green and still waiting', () => {
  const h = asked(1, '2030-01-15T13:30:00Z');
  const now = '2030-01-15T21:00:00Z';
  assert.equal(first(run([pr(1, { checks: [{ name: 'build', bucket: 'fail' }] })], h, now)).reason, 'required checks failing');
  assert.equal(first(run([pr(1, { reviewDecision: 'APPROVED' })], h, now)).reason, 'already approved');
  assert.equal(first(run([pr(1, { conflicting: true })], h, now)).reason, 'merge conflicts');
  assert.equal(first(run([pr(1, { checks: [{ name: 'build', bucket: 'pending' }] })], h, now)).kind, 'send');
});

test('a second ask in the thread restarts the clock', () => {
  const root = asked(1, '2030-01-12T13:30:00Z');
  root[0].replies = [{ ts: sec('2030-01-15T19:00:00Z'), user: 'UME', text: `${link(1)} needs re-approval` }];
  assert.equal(first(run([pr(1)], root, '2030-01-15T21:00:00Z')).kind, 'skip');
  assert.equal(first(run([pr(1)], root, '2030-01-16T21:00:00Z')).kind, 'send');
});

test('one nudge only: nudges are counted from the thread, and the next step is needs-owner', () => {
  const nudge = { ts: sec('2030-01-15T21:00:00Z'), user: 'UME', text: nudgeText(pr(1), config, false) };
  const h = asked(1, '2030-01-15T13:30:00Z');
  h[0].replies = [nudge];
  const waiting = first(run([pr(1)], h, '2030-01-16T15:59:00Z'));
  assert.equal(waiting.kind, 'skip');
  assert.equal(waiting.reason, 'nudged, waiting for a reaction');
  const p = run([pr(1)], h, '2030-01-16T16:00:00Z');
  assert.deepEqual(p.actions.map((a) => a.kind), ['needs-owner']);
  assert.equal(p.actions[0].thread_ts, h[0].ts);
  assert.equal(p.actions[0].channel_id, 'C1');
  assert.match(p.actions[0].reason, /nudged/);
  assert.match(preview(p), /^needs-owner {2}org\/web#1/);
});

test('a nudge from someone else, or a reply after the nudge, does not count as ours', () => {
  const ours = { ts: sec('2030-01-15T21:00:00Z'), user: 'UOTHER', text: nudgeText(pr(1), config, false) };
  const h = asked(1, '2030-01-15T13:30:00Z');
  h[0].replies = [ours];
  assert.equal(first(run([pr(1)], h, '2030-01-16T16:00:00Z')).kind, 'skip');
  const answered = asked(1, '2030-01-15T13:30:00Z');
  answered[0].replies = [{ ts: sec('2030-01-15T21:00:00Z'), user: 'UME', text: nudgeText(pr(1), config, false) }, { ts: sec('2030-01-16T14:00:00Z'), user: 'UA', text: 'looking' }];
  assert.equal(first(run([pr(1)], answered, '2030-01-16T16:00:00Z')).kind, 'skip');
});
