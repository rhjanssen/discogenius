import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJsonObject, parseJsonStringList } from "./json.js";

test("parseJsonObject returns plain objects and falls back to an empty object", () => {
  assert.deepEqual(parseJsonObject(' {"a":1,"b":"two"} '), { a: 1, b: "two" });
  const existing = { key: "value" };
  assert.equal(parseJsonObject(existing), existing);
  assert.deepEqual(parseJsonObject(null), {});
  assert.deepEqual(parseJsonObject(undefined), {});
  assert.deepEqual(parseJsonObject(""), {});
  assert.deepEqual(parseJsonObject("   "), {});
  assert.deepEqual(parseJsonObject("[1,2]"), {});
  assert.deepEqual(parseJsonObject([1, 2]), {});
  assert.deepEqual(parseJsonObject("42"), {});
  assert.deepEqual(parseJsonObject('"hello"'), {});
  assert.deepEqual(parseJsonObject("{not-json"), {});
});

test("parseJsonStringList parses string arrays, trims entries, and skips non-strings", () => {
  assert.deepEqual(parseJsonStringList('[" Rock ", "", "   ", "Pop", 42, null, {"x":1}]'), ["Rock", "Pop"]);
  assert.deepEqual(parseJsonStringList([" Live ", "", 7, "Remix"]), ["Live", "Remix"]);
  assert.deepEqual(parseJsonStringList(null), []);
  assert.deepEqual(parseJsonStringList(undefined), []);
  assert.deepEqual(parseJsonStringList("   "), []);
  assert.deepEqual(parseJsonStringList('{"a":"b"}'), []);
  assert.deepEqual(parseJsonStringList("[broken"), []);
});
