import assert from 'node:assert/strict';
import test from 'node:test';

import { PROMPTS, appendAnswer, promptFor } from '../assets/js/prompts.js';

const week = 7 * 24 * 60 * 60 * 1000;

test('the question changes once a week and comes round again', () => {
  const start = 2900 * week;
  assert.equal(promptFor(start), promptFor(start + week - 1));
  assert.notEqual(promptFor(start), promptFor(start + week));
  assert.equal(promptFor(start, 1), promptFor(start + week));
  assert.equal(promptFor(start, PROMPTS.length), promptFor(start));
  assert.equal(new Set(PROMPTS).size, PROMPTS.length);
});

test('an answer is added below what is already written', () => {
  assert.equal(appendAnswer('', 'Why?', ' Because. ', 100), 'Why?\n\nBecause.');
  assert.equal(appendAnswer('Before.\n', 'Why?', 'Because.', 100), 'Before.\n\nWhy?\n\nBecause.');
});

test('an answer that does not fit is refused, not cut off', () => {
  const full = 'Why?\n\nBecause.';
  assert.equal(appendAnswer('', 'Why?', 'Because.', full.length), full);
  assert.equal(appendAnswer('', 'Why?', 'Because.', full.length - 1), null);
});
