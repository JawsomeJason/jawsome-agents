import assert from 'node:assert/strict';
import { test } from 'node:test';
import { figmaValuesUnread } from './rules.mjs';

test('refuses node plus opacities with no file key or Figma tool (PLAT-909 brief)', () => {
  const spec = 'Figma node 7176:4130 (find the file link in the PR body; read the node with the Figma tools if you have them).\nput a shade disc at opacity 0.15, 0.30 and 0.35';
  assert.equal(figmaValuesUnread(spec), true);
});

test('passes when the brief quotes the node with its file key (PLAT-909 fix-order)', () => {
  const spec = 'Figma node 7176:4130 (file DkohomakO4apREdm81ofHT), largest to smallest: Shade 436 at 0.15 under Ring 436 at 0.85';
  assert.equal(figmaValuesUnread(spec), false);
});

test('passes when the brief names a Figma tool, and when it has no numeric values', () => {
  assert.equal(figmaValuesUnread('Figma node 1:23: call get_design_context; discs at opacity 0.5'), false);
  assert.equal(figmaValuesUnread('Match Figma node 7176:4130 and use tokens.'), false);
});
