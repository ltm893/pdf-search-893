import { test } from "node:test";
import assert from "node:assert/strict";
import {
  corpusTermsFromCounts,
  countTerms,
  isUsefulToken,
  mergeCorpusTerms,
  mergeCounts,
  normalizeToken,
  topWordsFromCounts,
} from "./vocab.mjs";

test("tokens drop possessives, stopwords, and short words", () => {
  assert.equal(normalizeToken("John's"), "john");
  assert.equal(isUsefulToken("john"), true);
  assert.equal(isUsefulToken("the"), false);
  assert.equal(isUsefulToken("of"), false);
});

test("term counts keep names and years and skip filler words", () => {
  const counts = countTerms("The Church of John's baptism, 1892. John's Church.");
  assert.equal(counts.get("church").count, 2);
  assert.equal(counts.get("church").display, "Church");
  assert.equal(counts.get("john").count, 2);
  assert.equal(counts.get("baptism").count, 1);
  assert.equal(counts.get("1892").count, 1);
  assert.equal(counts.has("the"), false);

  assert.deepEqual(topWordsFromCounts(counts, 2), [
    { term: "church", count: 2, display: "Church" },
    { term: "john", count: 2, display: "John" },
  ]);
});

test("corpus merge keeps terms that appear at least twice", () => {
  const first = countTerms("Church Church baptism");
  const second = countTerms("Baptism 1892");
  const merged = mergeCounts(new Map(), first);
  mergeCounts(merged, second);
  assert.equal(merged.get("baptism").count, 2);
  assert.equal(merged.get("baptism").display, "baptism");

  const stored = corpusTermsFromCounts(merged);
  assert.deepEqual(stored.map((row) => row.term), ["baptism", "church"]);

  const next = mergeCorpusTerms(stored, countTerms("Church"));
  assert.equal(next.find((row) => row.term === "church").count, 3);
});
