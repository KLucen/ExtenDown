import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceSearchOffset } from '../../src/demo/workspace-links.ts';

test('locates a saved search match after inserting unsaved lines above it', () => {
  const saved = '# Section\n  needle\nLast line';
  const draft = '# Section\nNew line\nAnother line\n  needle\nLast line';
  assert.equal(workspaceSearchOffset(draft, saved, 2, 'needle'), draft.indexOf('  needle'));
});

test('keeps the selected line for duplicate matches in the saved version', () => {
  const saved = 'needle\nMiddle line\nneedle';
  assert.equal(workspaceSearchOffset(saved, saved, 3, 'needle'), saved.lastIndexOf('needle'));
});

test('does not guess when a saved match is ambiguous or removed from the draft', () => {
  const saved = '# Section\nneedle';
  assert.equal(workspaceSearchOffset('needle\nNew line\nneedle', saved, 2, 'needle'), null);
  assert.equal(workspaceSearchOffset('# Section\nneedlework', saved, 2, 'needle'), null);
});

test('matches the search excerpt at the start of a long saved line', () => {
  const preview = '字'.repeat(180);
  const saved = preview + ' needle';
  const draft = 'New line\n' + saved;
  assert.equal(workspaceSearchOffset(draft, saved, 1, preview), 'New line\n'.length);
});
