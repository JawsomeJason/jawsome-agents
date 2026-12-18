import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUILD_ID_QUERY, TESTS_QUERY, client, sortBuild } from '../scripts/chromatic-sort.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/build.json', import.meta.url), 'utf8'));

function fakeFetch(log, { limitOnce = false } = {}) {
  let limited = false;
  return async (url, init) => {
    log.push(String(url));
    const headers = new Headers({ 'x-ratelimit-remaining': '100' });
    if (String(url).endsWith('/token')) return Response.json({ access_token: 't' }, { headers });
    if (String(url).startsWith('https://img.test/')) return new Response(new Uint8Array([1, 2, 3]), { headers });
    if (limitOnce && !limited) {
      limited = true;
      return new Response('', { status: 429, headers: { 'retry-after': '2' } });
    }
    const { query, variables } = JSON.parse(init.body);
    assert.ok(!/mutation|reviewTest/i.test(query));
    if (query === BUILD_ID_QUERY) return Response.json({ data: { project: { build: { id: 'Build:1' } } } }, { headers });
    return Response.json({ data: { build: { tests: fixture[variables.after ?? 'first'] } } }, { headers });
  };
}

test('pages through changed tests, writes images and a manifest', async () => {
  const log = [];
  const slept = [];
  const api = client({ fetchImpl: fakeFetch(log, { limitOnce: true }), sleep: async (ms) => slept.push(ms), getSecret: () => 'x' });
  const outDir = mkdtempSync(join(tmpdir(), 'cs-'));
  const { dir, manifest } = await sortBuild(api, { prUrl: 'https://example.test/o/r/pull/7', buildUrl: 'https://example.test/build?appId=abc&number=9', outDir, pr: { title: 'T', body: 'B' } });
  assert.equal(manifest.changes.length, 2);
  assert.deepEqual(Object.keys(manifest.changes[0].files), ['baseline', 'new', 'diff']);
  assert.deepEqual(Object.keys(manifest.changes[1].files), ['new']);
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.png')).length, 4);
  assert.ok(slept.includes(2000));
});

test('the queries contain no mutation', () => {
  for (const q of [BUILD_ID_QUERY, TESTS_QUERY]) assert.ok(!/mutation|reviewTest/i.test(q));
});
