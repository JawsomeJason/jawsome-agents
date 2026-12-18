#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const API = 'https://www.chromatic.com/api';
export const TOKEN_URL = 'https://www.chromatic.com/token';
const PAGE = 5;

export const BUILD_ID_QUERY = `query ($project: ID!, $number: Int!) { project(id: $project) { build(number: $number) { id number status } } }`;
export const TESTS_QUERY = `query ($id: ID!, $after: ID) {
  build(id: $id) {
    ... on CompletedBuild {
      tests(first: ${PAGE}, after: $after, statuses: [PENDING]) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          status
          baseline { id }
          visualComparisons {
            result
            platform { name }
            viewport { width }
            baseCapture { image { imageUrl } }
            headCapture { image { imageUrl } }
            diff { result diffImage { imageUrl } }
          }
        }
      }
    }
  }
}`;

export const secret = (service) => execFileSync('security', ['find-generic-password', '-w', '-s', service], { encoding: 'utf8' }).trim();

export function client({ fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), getSecret = secret } = {}) {
  let token;
  let nextAt = 0;
  const accessToken = async () => {
    if (token) return token;
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: getSecret('chromatic-client-id'), client_secret: getSecret('chromatic-client-secret'), resource: API });
    const res = await fetchImpl(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
    if (!res.ok) throw new Error(`token request failed: ${res.status}`);
    return (token = (await res.json()).access_token);
  };
  const gql = async (query, variables, retried = false) => {
    const wait = nextAt - Date.now();
    if (wait > 0) await sleep(wait);
    const res = await fetchImpl(API, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await accessToken()}` }, body: JSON.stringify({ query, variables }) });
    if (res.status === 429 && !retried) {
      await sleep(Number(res.headers.get('retry-after') ?? 60) * 1000);
      return gql(query, variables, true);
    }
    if (res.status === 401 && !retried) {
      token = undefined;
      return gql(query, variables, true);
    }
    if (!res.ok) throw new Error(`api ${res.status}`);
    if (Number(res.headers.get('x-ratelimit-remaining') ?? 1) < 1) nextAt = Number(res.headers.get('x-ratelimit-reset') ?? 0) * 1000;
    const json = await res.json();
    if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join('; '));
    return json.data;
  };
  return { gql, fetchImpl };
}

export async function changedTests(api, buildId) {
  const tests = [];
  for (let after; ; ) {
    const page = (await api.gql(TESTS_QUERY, { id: buildId, after })).build?.tests;
    if (!page) throw new Error('build is not completed');
    tests.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) return tests;
    after = page.pageInfo.endCursor;
  }
}

const safe = (s) => String(s).replace(/[^\w.-]+/g, '_');

export async function sortBuild(api, { prUrl, buildUrl, outDir, projectId, pr }) {
  const { searchParams } = new URL(buildUrl);
  const number = Number(searchParams.get('number'));
  const project = `Project:${searchParams.get('appId') ?? projectId}`;
  const build = (await api.gql(BUILD_ID_QUERY, { project, number })).project.build;
  const dir = join(outDir, `${safe(prUrl.split('/').slice(-3).join('-'))}-build${number}`);
  mkdirSync(dir, { recursive: true });
  const changes = [];
  for (const t of await changedTests(api, build.id)) {
    for (const [i, c] of t.visualComparisons.entries()) {
      const urls = { baseline: c.baseCapture?.image?.imageUrl, new: c.headCapture?.image?.imageUrl, diff: c.diff?.diffImage?.imageUrl };
      const files = {};
      for (const [kind, url] of Object.entries(urls)) {
        if (!url) continue;
        const res = await api.fetchImpl(url);
        if (!res.ok) continue;
        files[kind] = `${safe(t.id)}-${i}-${kind}.png`;
        writeFileSync(join(dir, files[kind]), Buffer.from(await res.arrayBuffer()));
      }
      changes.push({ test: t.id, hasBaseline: Boolean(t.baseline), browser: c.platform?.name, width: c.viewport?.width, result: c.result, files });
    }
  }
  const manifest = { prUrl, buildUrl, buildNumber: number, pr, changes };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { dir, manifest };
}

const ghPr = (url) => JSON.parse(execFileSync('gh', ['pr', 'view', url, '--json', 'title,body,headRefName'], { encoding: 'utf8' }));

async function main(argv) {
  const at = (flag, fallback) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : fallback);
  const pending = readFileSync(at('--pending', '/tmp/babysitter-chromatic-pending'), 'utf8').split('\n').filter(Boolean);
  const outDir = at('--out', join(homedir(), '.local', 'state', 'babysitter', 'chromatic', 'runs', new Date().toISOString().replace(/[-:]|\.\d+/g, '')));
  const only = at('--only');
  const api = client();
  const results = [];
  for (const line of pending) {
    const [prUrl, buildUrl] = line.split(' ');
    if (only && !prUrl.endsWith(`/${only}`)) continue;
    try {
      const { dir, manifest } = await sortBuild(api, { prUrl, buildUrl, outDir, pr: ghPr(prUrl) });
      results.push({ prUrl, dir, changes: manifest.changes.length });
    } catch (e) {
      results.push({ prUrl, error: e.message });
    }
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'index.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ outDir, results }, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
