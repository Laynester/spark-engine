import { test } from 'node:test';
import assert from 'node:assert/strict';
import { caretBlinkOn } from '../stage/caret.js';

test('caret blink toggles on a half-period square wave (0.53s on / 0.53s off)', () => {
  assert.equal(caretBlinkOn(0), true);
  assert.equal(caretBlinkOn(529), true);
  assert.equal(caretBlinkOn(530), false);
  assert.equal(caretBlinkOn(1059), false);
  assert.equal(caretBlinkOn(1060), true);
  assert.equal(caretBlinkOn(1600), false);
  // custom period: 250ms on / 250ms off
  assert.equal(caretBlinkOn(249, 500), true);
  assert.equal(caretBlinkOn(250, 500), false);
  assert.equal(caretBlinkOn(500, 500), true);
});
