import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
const dir = join(root, manifest.outputStyles);

test('every output style carries the frontmatter Claude Code reads', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.md'));
  assert.ok(files.length > 0);
  for (const f of files) {
    const front = readFileSync(join(dir, f), 'utf8').match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
    assert.match(front, /^name: \S/m, `${f} has no name`);
    assert.match(front, /^description: \S/m, `${f} has no description`);
  }
});
