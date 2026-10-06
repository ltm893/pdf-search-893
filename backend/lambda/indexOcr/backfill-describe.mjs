#!/usr/bin/env node
"use strict";

/**
 * One-shot backfill: rebuild VOCAB from PAGE text, then Haiku-describe READY docs
 * that do not yet have a description.
 *
 * Usage (from backend/):
 *   ./scripts/backfill-describe.sh
 *   ./scripts/backfill-describe.sh --force
 */

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, QueryCommand, UpdateCommand, PutCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import { summarizeText } from "./summarize.mjs";
import {
  VOCAB_PK, CORPUS_SK, EMPTY_OCR_DESCRIPTION, MIN_TEXT_CHARS, TOP_WORDS_N,
  countTerms, mergeCounts, topWordsFromCounts, corpusTermsFromCounts,
} from "./vocab.mjs";

const TABLE = process.env.INDEX_TABLE;
const FORCE = process.argv.includes("--force");

if (!TABLE) {
  console.error("INDEX_TABLE is required");
  process.exit(1);
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

async function scanAll(params) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const resp = await ddb.send(new ScanCommand({ ...params, ExclusiveStartKey }));
    items.push(...(resp.Items ?? []));
    ExclusiveStartKey = resp.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function main() {
  console.log(`Table ${TABLE}${FORCE ? " (force re-describe)" : ""}`);

  console.log("Scanning pages…");
  const pages = await scanAll({
    TableName: TABLE,
    FilterExpression: "begins_with(sk, :page)",
    ExpressionAttributeValues: { ":page": "PAGE#" },
  });
  console.log(`  ${pages.length} page items`);

  const byDoc = new Map();
  const corpus = new Map();
  for (const it of pages) {
    const key = it.s3Key || (it.pk || "").replace(/^DOC#/, "");
    if (!key) continue;
    if (!byDoc.has(key)) byDoc.set(key, []);
    byDoc.get(key).push(it);
    mergeCounts(corpus, countTerms(it.text || ""));
  }

  console.log(`Rebuilding vocab (${corpus.size} raw terms)…`);
  const terms = corpusTermsFromCounts(corpus);
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      pk: VOCAB_PK,
      sk: CORPUS_SK,
      terms,
      updatedAt: new Date().toISOString(),
    },
  }));
  console.log(`  stored top ${terms.length} terms (count >= 2)`);

  await deleteLegacyVocabTerms();

  console.log("Scanning document META…");
  const metas = await scanAll({
    TableName: TABLE,
    FilterExpression: "sk = :meta AND begins_with(pk, :doc)",
    ExpressionAttributeValues: { ":meta": "META", ":doc": "DOC#" },
  });
  const ready = metas.filter((m) => m.status === "READY");
  console.log(`  ${ready.length} READY documents`);

  let described = 0;
  let skipped = 0;
  let failed = 0;
  for (const meta of ready) {
    const key = meta.s3Key;
    if (!FORCE && meta.description) {
      skipped += 1;
      continue;
    }
    const docPages = (byDoc.get(key) || []).sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
    const combined = docPages.map((p) => p.text || "").join("\n");
    const topWords = topWordsFromCounts(countTerms(combined), TOP_WORDS_N);
    let description;
    try {
      description = await summarizeText(combined);
    } catch (err) {
      console.warn(`  Haiku failed ${key}: ${err.message}`);
      const trimmed = combined.replace(/\s+/g, " ").trim();
      description = trimmed.length < MIN_TEXT_CHARS ? EMPTY_OCR_DESCRIPTION : trimmed.slice(0, 180);
      failed += 1;
    }
    await ddb.send(new UpdateCommand({
      TableName: TABLE,
      Key: { pk: `DOC#${key}`, sk: "META" },
      UpdateExpression: "SET description = :d, topWords = :w, updatedAt = :u",
      ExpressionAttributeValues: {
        ":d": description,
        ":w": topWords,
        ":u": new Date().toISOString(),
      },
    }));
    described += 1;
    if (described % 10 === 0 || described === 1) {
      console.log(`  described ${described} (${key})`);
    }
  }

  console.log(`Done. described=${described} skipped=${skipped} haikuErrors=${failed}`);
}

async function queryAll(params) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const resp = await ddb.send(new QueryCommand({ ...params, ExclusiveStartKey }));
    items.push(...(resp.Items ?? []));
    ExclusiveStartKey = resp.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function batchDelete(keys) {
  let remaining = keys.map((it) => ({
    DeleteRequest: { Key: { pk: it.pk, sk: it.sk } },
  }));
  let deleted = 0;
  const total = remaining.length;
  while (remaining.length) {
    const chunk = remaining.slice(0, 25);
    remaining = remaining.slice(25);
    let RequestItems = { [TABLE]: chunk };
    for (let attempt = 0; attempt < 8; attempt++) {
      const resp = await ddb.send(new BatchWriteCommand({ RequestItems }));
      const unprocessed = resp.UnprocessedItems?.[TABLE] || [];
      if (!unprocessed.length) break;
      await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
      RequestItems = { [TABLE]: unprocessed };
    }
    deleted += chunk.length;
    if (deleted % 2000 === 0 || remaining.length === 0) {
      console.log(`  deleted ${deleted}/${total}`);
    }
  }
}

async function deleteLegacyVocabTerms() {
  console.log("Removing leftover per-term VOCAB items…");
  const leftovers = (await queryAll({
    TableName: TABLE,
    KeyConditionExpression: "pk = :pk",
    ExpressionAttributeValues: { ":pk": VOCAB_PK },
    ProjectionExpression: "pk, sk",
  })).filter((it) => it.sk !== CORPUS_SK);
  if (!leftovers.length) {
    console.log("  none");
    return;
  }
  await batchDelete(leftovers);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
