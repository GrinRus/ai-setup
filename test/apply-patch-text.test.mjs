import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPatchText } from '../src/apply-patch-text.mjs';

test('a simple apply_patch update predicts the entire resulting file', () => {
  const cases = [
    ['a\nold\nz\n', ['@@', ' a', '-old', '+new', ' z'], 'a\nnew\nz\n'],
    ['a\nold\nz', ['-old', '+new'], 'a\nnew\nz'],
    ['old\n', ['@@', '-old', '++new'], '+new\n'],
    ['a\nold\nz\n', ['@@', ' old', '+insert'], 'a\nold\ninsert\nz\n'],
    ['a\nold\nz\n', ['@@', ' old', '-z'], 'a\nold\n'],
    ['a\nb\nc\n', ['@@', '-a', '+A', ' b', '-c', '+C'], 'A\nb\nC\n'],
    ['a\nold\n\n', ['@@', '-old', '+new'], 'a\nnew\n\n'],
    ['old\n', ['@@', '-old', '+ё😀'], 'ё😀\n'],
    ['only\n', ['@@', '-only'], ''],
    ['only', ['@@', '-only'], ''],
  ];
  for (const [original, rows, expected] of cases) {
    assert.equal(applyPatchText('Update', rows, original), expected);
  }
});

test('an add predicts a new file, including its final newline', () => {
  assert.equal(applyPatchText('Add', ['+one', '+two'], undefined), 'one\ntwo\n');
  assert.equal(applyPatchText('Add', ['+one', '+'], undefined), 'one\n\n');
  assert.equal(applyPatchText('Add', ['+'], undefined), '\n');
  assert.equal(applyPatchText('Add', [], undefined), undefined);
  assert.equal(applyPatchText('Add', ['+one'], ''), undefined);
  assert.equal(applyPatchText('Add', ['+one'], 'old\n'), undefined);
  assert.equal(applyPatchText('Add', ['one'], undefined), undefined);
  assert.equal(applyPatchText('Add', ['++'], undefined), undefined);
  assert.equal(applyPatchText('Add', ['++', '+'], undefined), undefined);
});

test('only an exact and unique whole-line match is accepted', () => {
  for (const [original, rows] of [
    ['a\nold\nz\n', ['@@', '-ol', '+new']],
    ['a\nold\nz\n', ['@@', '-old ', '+new']],
    ['old\nx\nold\n', ['@@', '-old', '+new']],
    ['x\nx\nx\n', ['@@', '-x', ' x', '+new']],
    ['\n\n\n', ['@@', '-\u200b', '+new']],
    ['', ['@@', '-', '+new']],
    ['old\n', ['@@', '+new']],
    // OMP may ignore blank context or match whitespace fuzzily.
    ['\nv0\nv1\n', [' ', '+insert']],
    ['\n\t\n\n', [' \t', '+added', '-']],
    ['a\nold\n\n', ['@@', '-old', '+new', ' ']],
    // OMP may collapse newly exposed empty rows without a final newline.
    ['  \nx\nx \n\n\n  ', ['-', '-  ']],
    ['a\nb\n\nc', ['-c']],
  ]) {
    assert.equal(applyPatchText('Update', rows, original), undefined);
  }
});

test('unsupported and invalid sections are not guessed', () => {
  for (const rows of [
    [], ['@@'], ['@@ detail', '-old', '+new'],
    ['@@', '-old', '+new', '@@', '-last', '+next'],
    ['@@', '-old', '+new', '*** End of File'],
    ['@@', '-old', '+new', '*** Move to: target'],
    ['@@', '-old', '+new\nnext'],
    ['@@', '-old', '+new\r'],
    ['@@', '-old', '+\0'],
    ['@@', '-old', '+\uFEFF'],
    ['@@', '-old', '+\uD800'],
    ['@@', ' old'],
    ['@@', '-old', '+old'],
  ]) {
    assert.equal(applyPatchText('Update', rows, 'old\n'), undefined);
  }
  assert.equal(applyPatchText('Update', null, 'old\n'), undefined);
  assert.equal(applyPatchText('Update', [undefined], 'old\n'), undefined);
  assert.equal(applyPatchText('Update', ['-old', '+new'], undefined), undefined);
  for (const text of ['old\r\n', 'old\0', '\uFEFFold', '\uD800']) {
    assert.equal(applyPatchText('Update', ['-old', '+new'], text), undefined);
  }
  assert.equal(applyPatchText('Delete', ['-old'], 'old\n'), undefined);
});
