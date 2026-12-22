import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DirectorEngine } from '../engine/engine.js';
import { LList } from '../lingo/values.js';
import * as caret from '../stage/caret.js';

const CH = 8;
const measure = (s: string): number => s.length * CH;

/** An engine with editable fields on channels 12, 13, …; the stage measures 8px
 *  per character and 11px per line. */
function fields(texts: { text: string; wrap?: number; width?: number; autoTab?: number }[], script = '') {
  let e: DirectorEngine;
  const layout = (channel: number) => {
    const f = texts[channel - 12];
    const text = String(e.getMemberProp(refs[channel - 12], 'text'));
    return caret.layoutField(text, measure, { width: f.width ?? 80, wrap: !!f.wrap, align: 'left', lineH: 11, glyphH: 10 });
  };
  const adapter = {
    setBackground() {},
    resize() {},
    refreshChannel() {},
    setChannel() {},
    caretIndexAt: (ch: number, x: number, y: number) => caret.fieldIndexAt(layout(ch), measure, x, y),
    caretMove: (ch: number, at: number, to: 'up' | 'down' | 'home' | 'end') => caret.fieldMove(layout(ch), measure, at, to),
  };
  e = new DirectorEngine(adapter as never);
  if (script) e.addScriptMember('Behaviour', 'movie', script);
  const refs = texts.map((f, i) => {
    const m = e.addScriptMember(`Fld${i}`, 'unknown', '');
    m.kind = 'text';
    const ref = e.getMember(m.number, m.castLibNumber)!;
    e.setMemberProp(ref, 'editable', 1);
    e.setMemberProp(ref, 'wordWrap', f.wrap ?? 0);
    e.setMemberProp(ref, 'autoTab', f.autoTab ?? 0);
    e.setMemberProp(ref, 'text', f.text);
    e.setSpriteProp(e.getSprite(12 + i), 'member', ref);
    return ref;
  });
  e.setThe('keyboardfocussprite', [], 12);
  const key = (k: string, code: number, mods = {}): void => {
    e.dispatchKeyEvent('keyDown', k, code, mods);
    e.dispatchKeyEvent('keyUp', k, code, {});
  };
  return { e, key, text: (i = 0) => e.getMemberProp(refs[i], 'text'), sel: () => e.focusedFieldSelectionText(), at: () => e.focusedFieldEditState()!.start };
}
const the = (e: DirectorEngine, name: string) => e.interp.evalExpressionString(`the ${name}`);

test('no browser key is mistaken for another Director key: Home must not read as Return', () => {
  const { e } = fields([{ text: '' }]);
  const code = (key: string, web: number, mods = {}): unknown => {
    e.dispatchKeyEvent('keyDown', key, web, mods);
    e.dispatchKeyEvent('keyUp', key, web, mods);
    return the(e, 'keyCode');
  };
  assert.equal(code('Enter', 13), 36);
  assert.equal(code('Enter', 13, { numpad: true }), 76);
  assert.equal(code('Home', 36), 115);
  assert.equal(code('End', 35), 119);
  assert.equal(code('PageUp', 33), 116);
  assert.equal(code('PageDown', 34), 121);
  assert.equal(code('Delete', 46), 117, 'the chat bar clears itself on 117');
  assert.equal(code('+', 107), 69);
  assert.equal(code('/', 111), 75);
  const real = new Set([36, 76, 51, 48, 8, 9]);
  for (const web of [19, 45, 91, 93, 144, 145, 173, 181, 255]) assert.ok(!real.has(code('Unidentified', web) as number), `${web}`);
});

test('a modifier alone is a state, not a key press', () => {
  const { e } = fields([{ text: '' }]);
  e.dispatchKeyEvent('keyDown', 'q', 81);
  e.dispatchKeyEvent('keyUp', 'q', 81);
  e.dispatchKeyEvent('keyDown', 'Shift', 16, { shift: true });
  assert.equal(the(e, 'shiftDown'), 1);
  assert.equal(the(e, 'keyPressed'), '');
  assert.equal(the(e, 'key'), 'q');
  assert.equal(the(e, 'keyCode'), 12);
});

test('a key stays held only while it is down, whatever Shift or Cmd did meanwhile', () => {
  const { e } = fields([{ text: '' }]);
  e.dispatchKeyEvent('keyDown', 'A', 65, { shift: true });
  e.dispatchKeyEvent('keyUp', 'Shift', 16, {});
  assert.equal(the(e, 'keyPressed'), 'A');
  e.dispatchKeyEvent('keyUp', 'a', 65, {});
  assert.equal(the(e, 'keyPressed'), '', 'released as "a" what was pressed as "A"');
  // macOS never reports the release of a key let go while Cmd is down.
  e.dispatchKeyEvent('keyDown', 'k', 75, { meta: true });
  e.dispatchKeyEvent('keyUp', 'Meta', 91, {});
  assert.equal(the(e, 'keyPressed'), '');
});

test('Return starts a new line in a wrapping field only', () => {
  const many = fields([{ text: 'ab', wrap: 1 }]);
  many.key('ArrowLeft', 37);
  many.key('Enter', 13);
  assert.equal(many.text(), 'a\rb');
  many.key('x', 88);
  assert.equal(many.text(), 'a\rxb');
  const one = fields([{ text: 'ab' }]);
  one.key('Enter', 13);
  assert.equal(one.text(), 'ab');
  one.e.insertFocusedFieldText('c\r\nd');
  assert.equal(one.text(), 'abc d', 'pasted lines join up in a one-line field');
  many.e.insertFocusedFieldText('1\r\n2\n3');
  assert.equal(many.text(), 'a\rx1\r2\r3b');
});

test('Up, Down, Home and End follow the wrapped lines', () => {
  // 80px = 10 characters: "one two " / "three four" / "five"
  const f = fields([{ text: 'one two three four\rfive', wrap: 1 }]);
  assert.equal(f.at(), 23);
  f.key('ArrowUp', 38);
  assert.equal(f.at(), 12, 'same column one line up');
  f.key('ArrowUp', 38);
  assert.equal(f.at(), 4);
  f.key('End', 35);
  assert.equal(f.at(), 7, 'before the space the line broke at');
  f.key('ArrowDown', 40);
  assert.equal(f.at(), 15);
  f.key('Home', 36);
  assert.equal(f.at(), 8);
  f.key('ArrowUp', 38);
  f.key('ArrowUp', 38);
  assert.equal(f.at(), 0, 'up from the first line goes to its start');
});

test('Shift extends the selection from where it began, in both directions', () => {
  const f = fields([{ text: 'hello world' }]);
  const S = { shift: true };
  f.key('ArrowLeft', 37, S);
  f.key('ArrowLeft', 37, S);
  assert.equal(f.sel(), 'ld');
  f.key('ArrowRight', 39, S);
  assert.equal(f.sel(), 'd');
  f.key('Home', 36, S);
  assert.equal(f.sel(), 'hello world');
  f.key('ArrowRight', 39);
  f.key('Home', 36);
  f.key('ArrowRight', 39, S);
  f.key('ArrowRight', 39, S);
  f.key('ArrowLeft', 37, S);
  assert.equal(f.sel(), 'h');
  f.key('X', 88, S);
  assert.equal(f.text(), 'Xello world');
});

test('the mouse selects on the line it is on; Shift-click extends, double click takes the word', () => {
  const f = fields([{ text: 'one two three four', wrap: 1 }]);
  const press = (x: number, y: number): void => {
    f.e.dispatchPointerEvent('mouseDown', 12, x, y);
    f.e.dispatchPointerEvent('mouseUp', 12, x, y);
  };
  press(16, 15);
  assert.equal(f.at(), 10);
  f.e.shiftDown = true;
  press(40, 15);
  f.e.shiftDown = false;
  assert.equal(f.sel(), 'ree');
  press(24, 4);
  press(24, 4);
  assert.equal(f.sel(), 'one');
});

test('Tab moves on to the next editable field when the field has autoTab', () => {
  const f = fields([{ text: 'a', autoTab: 1 }, { text: 'bb', autoTab: 1 }, { text: 'c' }]);
  f.key('Tab', 9);
  assert.equal(f.e.keyboardFocusSprite, 13);
  assert.equal(f.at(), 2);
  f.key('Tab', 9);
  f.key('Tab', 9);
  assert.equal(f.e.keyboardFocusSprite, 14, 'no autoTab: stays');
  assert.equal(f.text(2), 'c');
});

test('the clipboard shortcuts do not reach the movie, which wipes the chat bar on them', () => {
  const f = fields([{ text: 'hello' }], 'on keyDown me\n  member("Fld0").text = "wiped"\n  return 1\nend');
  const wipe = f.e.interp.makeInstance(f.e.resolveScript('Behaviour')!);
  f.e.setSpriteProp(f.e.getSprite(12), 'scriptInstanceList', new LList([wipe]));
  for (const [k, c] of [['c', 67], ['v', 86], ['x', 88], ['a', 65]] as const) f.key(k, c, { meta: true });
  assert.equal(f.text(), 'hello');
  assert.equal(f.sel(), 'hello');
  f.key('q', 81);
  assert.equal(f.text(), 'wiped', 'other keys still do, and the handler did not pass this one on');
});

test('a field line keeps every character, and places it by the alignment', () => {
  const lay = (text: string, wrap: boolean, align = 'left') =>
    caret.layoutField(text, measure, { width: 80, wrap, align, lineH: 11, glyphH: 10 });
  const lines = (text: string, wrap = true) => lay(text, wrap).lines.map((l) => [l.start, l.text]);
  assert.deepEqual(lines('one two three'), [[0, 'one two '], [8, 'three']]);
  assert.deepEqual(lines('abcdefghijkl'), [[0, 'abcdefghij'], [10, 'kl']], 'a word wider than the field breaks');
  assert.deepEqual(lines('a\r\nb\r'), [[0, 'a'], [3, 'b'], [5, '']]);
  assert.deepEqual(lines('one two three', false), [[0, 'one two three']]);
  assert.deepEqual(lay('abcd', false, 'center').lines.map((l) => l.x), [24]);
  assert.deepEqual(lay('abcd', false, 'right').lines.map((l) => l.x), [48]);
  assert.deepEqual(caret.fieldPoint(lay('one two three', true), measure, 9), { line: 1, x: 8, y: 11 });
  assert.deepEqual(caret.fieldPoint(lay('', false, 'center'), measure, 0), { line: 0, x: 40, y: 0 });
});

test('a field scrolls just enough to keep the caret in the box', () => {
  assert.equal(caret.scrollTo(0, 50, 1, 80), 0);
  assert.equal(caret.scrollTo(0, 120, 1, 80), 41);
  assert.equal(caret.scrollTo(41, 100, 1, 80), 41, 'moving inside the view does not scroll');
  assert.equal(caret.scrollTo(41, 16, 1, 80), 16);
  assert.equal(caret.scrollTo(0, 0, 12, 10), 0, 'a line taller than the box stays at the top');
});

test('a key the sprite handler does not pass on never reaches the field', () => {
  const f = fields([{ text: '' }], 'on keyDown me\n  if the key = "x" then return 1\n  pass()\nend');
  f.e.setSpriteProp(f.e.getSprite(12), 'scriptInstanceList', new LList([f.e.interp.makeInstance(f.e.resolveScript('Behaviour')!)]));
  for (const [k, c] of [['a', 65], ['x', 88], ['b', 66]] as const) f.key(k, c);
  assert.equal(f.text(), 'ab');
});
