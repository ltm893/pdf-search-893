import { test } from "node:test";
import assert from "node:assert/strict";
import { foldersFromQuery, rankSuggestions, snippet } from "./query.mjs";

test("box filter splits, decodes, and drops unsafe names", () => {
  assert.deepEqual(
    foldersFromQuery({ queryStringParameters: { boxes: "BOX006, BOX+007, BOX006, .., a/b, a\\c, " } }),
    ["BOX006", "BOX 007"],
  );
  assert.deepEqual(
    foldersFromQuery({
      multiValueQueryStringParameters: { boxes: ["BOX006", "BOX%20008"] },
    }),
    ["BOX006", "BOX 008"],
  );
  assert.deepEqual(foldersFromQuery({}), []);
});

test("snippet windows around the match and falls back when it is missing", () => {
  const text = `${"a".repeat(120)}Church Record${"b".repeat(120)}`;
  const hit = snippet(text, "church record");
  assert.match(hit, /^…/);
  assert.match(hit, /Church Record/);
  assert.match(hit, /…$/);

  assert.equal(snippet("Church Record", "church"), "Church Record");
  assert.equal(snippet("x".repeat(200), "missing"), "x".repeat(180));
});

test("suggestions match a prefix and keep the highest counts", () => {
  const terms = [
    { term: "church", display: "Church", count: 4 },
    { term: "chester", display: "Chester", count: 9 },
    { term: "john", display: "John", count: 2 },
  ];
  assert.deepEqual(rankSuggestions(terms, "ch"), [
    { term: "chester", display: "Chester", count: 9 },
    { term: "church", display: "Church", count: 4 },
  ]);
  assert.equal(rankSuggestions(terms, "", 1)[0].term, "chester");
  assert.deepEqual(rankSuggestions([], "ch"), []);
});
