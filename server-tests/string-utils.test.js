const test = require('node:test');
const assert = require('node:assert/strict');
const { StringUtils } = require('../server/src/utils/string-utils');

test('StringUtils should exist', () => {
  assert.equal(typeof StringUtils, 'function', 'StringUtils should be a function');
});

test('should create a timestamp', () => {
  const timestamp = StringUtils.getDateString();
  assert.ok(typeof timestamp === 'string' && timestamp.length > 0, 'Should return a non-empty string');
});

test('an object saved over an indented file keeps that file\'s indent and final line break', () => {
  const source = '{\n  "a": 1,\n  "b": [\n    "x"\n  ]\n}\n';
  const out = StringUtils.setObjectToStringLikeSource({ a: 2, b: ['x'] }, source);
  assert.equal(out, '{\n  "a": 2,\n  "b": [\n    "x"\n  ]\n}\n');
});

test('a tab-indented file stays tab-indented, and no final line break is added', () => {
  const out = StringUtils.setObjectToStringLikeSource({ a: 1 }, '{\n\t"a": 0\n}');
  assert.equal(out, '{\n\t"a": 1\n}');
});

test('a one-line file stays one line', () => {
  assert.equal(StringUtils.setObjectToStringLikeSource({ a: 1 }, '{"a":0}'), '{"a":1}');
});

test('a string is saved as it is, and a missing source file falls back to one line', () => {
  assert.equal(StringUtils.setObjectToStringLikeSource('{ "a": 1 }', '{\n  "a": 0\n}'), '{ "a": 1 }');
  assert.equal(StringUtils.setObjectToStringLikeSource({ a: 1 }, false), '{"a":1}');
});
