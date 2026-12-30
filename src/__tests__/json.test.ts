/**
 * The JSON primitives every reader of a repo's files shares: what counts as an
 * object, a file's text read as one, and JSON written back as its file had it.
 */

import { describe, expect, test } from 'vitest';

import { inStyleOf, isRecord, isStringArray, keysOf, parseRecord, withoutMark } from '../json.js';

describe('the narrowing primitives', () => {
  test.each([[{}, true], [{ a: 1 }, true], [[], false], [null, false], ['a', false], [undefined, false]])('isRecord(%j) is %s', (value, expected) => {
    expect(isRecord(value)).toBe(expected);
  });

  test.each([[[], true], [['a', 'b'], true], [['a', 1], false], ['a', false], [{ length: 0 }, false]])('isStringArray(%j) is %s', (value, expected) => {
    expect(isStringArray(value)).toBe(expected);
  });

  test.each([[{ b: 1, a: 2 }, ['b', 'a']], [['x'], []], ['x', []], [null, []], [undefined, []]])('keysOf(%j) is %j', (value, expected) => {
    expect(keysOf(value)).toEqual(expected);
  });
});

describe('parseRecord', () => {
  test('reads an object, one that opens with a byte order mark included', () => {
    expect(parseRecord('{"a":1}')).toEqual({ a: 1 });
    expect(parseRecord('\uFEFF{"a":1}')).toEqual({ a: 1 });
  });

  test.each([null, '', '\uFEFF', '{', '[]', 'null', '"a"', '1'])('is null for %j', (text) => {
    expect(parseRecord(text)).toBeNull();
  });
});

test('withoutMark drops one leading byte order mark, and no other', () => {
  expect(withoutMark('\uFEFFa\uFEFF')).toBe('a\uFEFF');
  expect(withoutMark('a')).toBe('a');
});

describe('inStyleOf', () => {
  test.each([
    ['two spaces', '{\n  "a": 1\n}\n', '{\n  "b": 2\n}\n'],
    ['tabs', '{\n\t"a": 1\n}\n', '{\n\t"b": 2\n}\n'],
    ['four spaces and Windows line endings', '{\r\n    "a": 1\r\n}\r\n', '{\r\n    "b": 2\r\n}\r\n'],
    ['no last newline', '{\n  "a": 1\n}', '{\n  "b": 2\n}'],
    ['one line, which gets the default indent', '{"a":1}', '{\n  "b": 2\n}'],
  ])('lays JSON out as the text it replaces was: %s', (_, raw, expected) => {
    expect(inStyleOf(raw, { b: 2 })).toBe(expected);
  });
});
