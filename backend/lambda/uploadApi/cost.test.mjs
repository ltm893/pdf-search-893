import { test } from "node:test";
import assert from "node:assert/strict";
import {
  NOVA_INPUT_TOKENS,
  NOVA_MAX_OUTPUT_TOKENS,
  estimateIngestBatch,
  estimateIngestCost,
  estimateTokens,
} from "./cost.mjs";

test("a 12-page PDF is Textract pages plus one Nova Lite ceiling", () => {
  const cost = estimateIngestCost(12);
  assert.equal(cost.pages, 12);
  assert.equal(cost.textractUsd, 0.018);
  assert.equal(cost.novaInputTokens, NOVA_INPUT_TOKENS);
  assert.equal(cost.novaOutputTokens, NOVA_MAX_OUTPUT_TOKENS);
  assert.ok(cost.novaUsd > 0);
  assert.ok(cost.novaUsd < 0.001);
  assert.equal(cost.totalUsd, Math.round((cost.textractUsd + cost.novaUsd) * 1e6) / 1e6);
});

test("a batch adds each PDF", () => {
  const batch = estimateIngestBatch([
    { key: "BOX012/0003.pdf", pages: 12 },
    { key: "BOX012/0004.pdf", pages: 1 },
  ]);
  assert.equal(batch.pages, 13);
  assert.equal(batch.textractUsd, 0.0195);
  assert.equal(batch.items.length, 2);
  assert.equal(batch.items[0].key, "BOX012/0003.pdf");
  assert.equal(batch.rates.textractUsdPerPage, 0.0015);
  assert.equal(batch.rates.novaInputUsdPerMillion, 0.06);
  assert.equal(batch.rates.novaOutputUsdPerMillion, 0.24);
});

test("token estimate counts 4 characters as one token", () => {
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(1), 1);
  assert.equal(estimateTokens(8000), 2000);
});

test("zero pages is rejected", () => {
  assert.throws(() => estimateIngestCost(0), /pages must be a positive number/);
});
