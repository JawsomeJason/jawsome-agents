import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JEV_MODEL, SDK_DIR, loadSdkFrom, main, resolveKey } from '../scripts/jev-watch/jev-watch.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/jev-watch/jev-watch.mjs', import.meta.url));
const KEY = 'sk-test-secret-key';

const EVENT = {
  kind: 'build',
  table: { model: 'claude-opus-5-5', effort: 'medium' },
  spec: 'Build the card component.',
  models: { 'claude-opus-5-5': 'builds', 'claude-sonnet-5-5': '' },
  efforts: { medium: 'builds', high: '' },
};

function fakeSdk({ pick = { model: 'claude-opus-5-5', effort: 'medium' }, fail } = {}) {
  const seen = { clients: [], requests: [] };
  return {
    seen,
    choice: (instructions, criteria) => ({ type: 'choice', instructions, criteria }),
    TypeSafeClient: class {
      constructor(config) {
        seen.clients.push(config);
      }
      async systemOne(request, options) {
        seen.requests.push({ request, options });
        if (fail) throw fail;
        return {
          model: 'jev-1.16.0',
          answers: { model: { choice: pick.model, confidence: 0.91 }, effort: { choice: pick.effort, confidence: 0.64 } },
        };
      }
    },
  };
}

const run = (sdk, event = EVENT, extra = {}) => main(event, { loadSdk: async () => sdk, key: () => KEY, ...extra });

test('jev watch: an agreeing answer reports the picks, confidences and agreement', async () => {
  const sdk = fakeSdk();
  assert.deepEqual(await run(sdk), {
    status: 'ok',
    jev: { model: 'claude-opus-5-5', effort: 'medium' },
    confidence: { model: 0.91, effort: 0.64 },
    agree: { model: true, effort: true, both: true },
    jevModel: 'jev-1.16.0',
  });
});

test('jev watch: a disagreeing answer reports which pick differs', async () => {
  const result = await run(fakeSdk({ pick: { model: 'claude-sonnet-5-5', effort: 'medium' } }));
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.agree, { model: false, effort: true, both: false });
  assert.deepEqual(result.jev, { model: 'claude-sonnet-5-5', effort: 'medium' });
});

test('jev watch: it pins the model, disables retries, sends the key to the client only, and offers exactly the given choices', async () => {
  const sdk = fakeSdk();
  await run(sdk);
  const [config] = sdk.seen.clients;
  assert.equal(config.defaultModel, JEV_MODEL);
  assert.equal(JEV_MODEL, 'jev-1.16.0');
  assert.equal(config.retry.maxRetries, 0);
  assert.equal(config.apiKey, KEY);
  const { request, options } = sdk.seen.requests[0];
  assert.deepEqual(Object.keys(request.questions.model.criteria), ['claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.equal(request.questions.model.criteria['claude-sonnet-5-5'], null);
  assert.deepEqual(Object.keys(request.questions.effort.criteria), ['medium', 'high']);
  assert.deepEqual(request.state, { kind: 'build', brief: 'Build the card component.' });
  assert.equal(options.timeout, 5000);
  assert.equal(options.signal, undefined);
});

test('jev watch: an API error, a timeout, a missing key and a missing SDK each return a status and never throw', async () => {
  const boom = Object.assign(new Error(`bad request for ${KEY}`), { name: 'BadRequestError' });
  const slow = Object.assign(new Error('timed out'), { name: 'APITimeoutError' });
  const error = await run(fakeSdk({ fail: boom }));
  assert.equal(error.status, 'error');
  assert.match(error.error, /BadRequestError/);
  assert.ok(!JSON.stringify(error).includes(KEY));
  assert.equal((await run(fakeSdk({ fail: slow }))).status, 'timeout');
  assert.deepEqual(await main(EVENT, { loadSdk: async () => fakeSdk(), key: () => '' }), { status: 'no-key' });
  assert.deepEqual(await main(EVENT, { loadSdk: async () => { throw new Error('Cannot find package'); }, key: () => KEY }), { status: 'sdk-missing' });
});

test('jev watch: the key comes from the environment first, then the login keychain on macOS only', () => {
  const calls = [];
  const keychain = (cmd, args) => {
    calls.push([cmd, ...args]);
    return `${KEY}\n`;
  };
  assert.equal(resolveKey({ TYPESAFE_API_KEY: 'from-env' }, 'darwin', keychain), 'from-env');
  assert.equal(calls.length, 0);
  assert.equal(resolveKey({}, 'darwin', keychain), KEY);
  assert.deepEqual(calls[0], ['security', 'find-generic-password', '-s', 'TypeSafe API', '-a', 'TYPESAFE_API_KEY', '-w']);
  assert.equal(resolveKey({}, 'linux', keychain), '');
  assert.equal(resolveKey({}, 'darwin', () => { throw new Error('not found'); }), '');
});

test('jev watch: run as a script with no key it prints one JSON line and exits 0', () => {
  const env = { ...process.env, PATH: '/nonexistent', TYPESAFE_API_KEY: '' };
  const r = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify(EVENT), encoding: 'utf8', env });
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { status: 'no-key' });
});

test('jev watch: the SDK loads from an install folder outside the repo, and a folder without it reports sdk-missing', async () => {
  assert.match(SDK_DIR, /\.config\/orca-mode\/jev-watch$/);
  await assert.rejects(loadSdkFrom('/nonexistent-jev-watch-dir'));
  const result = await main(EVENT, { loadSdk: () => loadSdkFrom('/nonexistent-jev-watch-dir'), key: () => KEY });
  assert.deepEqual(result, { status: 'sdk-missing' });
});
