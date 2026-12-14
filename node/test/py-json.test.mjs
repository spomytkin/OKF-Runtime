import assert from "node:assert/strict";
import test from "node:test";
import {
  PyFloat,
  pyJsonDumps,
  pyJsonLoads,
  pyJsonLoadsFast,
} from "../src/py.mjs";

// pyJsonLoadsFast must be indistinguishable from pyJsonLoads: compare
// by re-dumping both with sorted keys (int 1 vs float 1.0, big ints,
// NaN/Infinity all render distinctly).
const CASES = [
  '{"a": 1, "b": 1.0, "c": -0, "d": -0.0, "e": 1e5, "f": 1.5e-7}',
  '{"big": 123456789012345678901234567890, "neg": -98765432109876543210}',
  '{"s": "text", "list": [1, "two", 3.0, null, true, false], "empty": {}, "arr": []}',
  '{"__proto__": {"polluted": true}, "constructor": "x", "toString": 1}',
  '{"dup": 1, "dup": 2}',
  '{"unicode": "\\u00e9\\ud83d\\ude00", "esc": "a\\nb\\t\\"q\\""}',
  '{"nan": NaN, "inf": Infinity, "ninf": -Infinity}',
  '{"nested": {"deep": [{"x": 2.5}, {"y": 2}]}}',
  '"just a string"',
  "42",
  "4.0",
  "null",
  "[1, 2.0, 3]",
];

test("pyJsonLoadsFast matches pyJsonLoads", () => {
  for (const text of CASES) {
    const slow = pyJsonDumps(pyJsonLoads(text), { sortKeys: true });
    const fast = pyJsonDumps(pyJsonLoadsFast(text), { sortKeys: true });
    assert.equal(fast, slow, text);
  }
});

test("pyJsonLoadsFast keeps int/float/bigint types", () => {
  const value = pyJsonLoadsFast('{"i": 1, "f": 1.0, "big": 12345678901234567890}');
  assert.equal(typeof value.i, "bigint");
  assert.ok(value.f instanceof PyFloat);
  assert.equal(value.big, 12345678901234567890n);
});

test("pyJsonLoadsFast dicts have null prototypes", () => {
  const value = pyJsonLoadsFast('{"a": {"b": 1}, "list": [{"c": 2}]}');
  assert.equal(Object.getPrototypeOf(value), null);
  assert.equal(Object.getPrototypeOf(value.a), null);
  assert.equal(Object.getPrototypeOf(value.list[0]), null);
  assert.equal(value["constructor"], undefined);
  const noNumbers = pyJsonLoadsFast('{"a": {"b": "x"}}');
  assert.equal(Object.getPrototypeOf(noNumbers.a), null);
});

test("pyJsonLoadsFast malformed input raises Python-style error", () => {
  for (const text of ['{"a": }', "{bad}", "[1,]", '{"a": 1} extra', ""]) {
    assert.throws(
      () => pyJsonLoadsFast(text),
      (error) => error.pyValueError === true,
      text,
    );
  }
});
