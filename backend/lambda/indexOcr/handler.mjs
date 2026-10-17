"use strict";

import { TextractClient, GetDocumentTextDetectionCommand } from "@aws-sdk/client-textract";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { summarizeText } from "./summarize.mjs";
import {
  VOCAB_PK, CORPUS_SK, EMPTY_OCR_DESCRIPTION, MIN_TEXT_CHARS, TOP_WORDS_N,
  countTerms, topWordsFromCounts, mergeCorpusTerms,
} from "./vocab.mjs";
import { filenameFromKey, folderFromKey, messagesFromEvent } from "./events.mjs";

const textract = new TextractClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const INDEX_TABLE = process.env.INDEX_TABLE;
const DOCS_BUCKET = process.env.DOCS_BUCKET;
const MAX_TEXT = 350_000;

export const handler = async (event) => {
  const messages = messagesFromEvent(event);
  for (const msg of messages) {
    if (!msg.JobId) continue;
    const s3Key = await resolveS3Key(msg);
    if (!s3Key) {
      console.error("No S3 key for job", msg.JobId);
      continue;
    }
    if (msg.Status && msg.Status !== "SUCCEEDED") {
      console.warn("Textract job not succeeded, discarding upload", msg.JobId, msg.Status, s3Key);
      await discardFailedUpload(s3Key, msg.JobId);
      continue;
    }
    await indexJob(msg.JobId, s3Key);
  }
  return { indexed: messages.length };
};

async function resolveS3Key(msg) {
  const fromLocation = msg.DocumentLocation?.S3ObjectName;
  if (fromLocation) return fromLocation;
  if (!msg.JobId) return msg.JobTag || "";
  const existing = await ddb.send(new GetCommand({
    TableName: INDEX_TABLE,
    Key: { pk: `JOB#${msg.JobId}`, sk: "META" },
  }));
  return existing.Item?.s3Key || msg.JobTag || "";
}

async function indexJob(jobId, s3Key) {
  if (!(await objectExists(s3Key))) {
    console.warn("PDF gone, skip index", s3Key, jobId);
    return;
  }
  const pages = new Map();
  let nextToken;
  let pageCount = 0;

  do {
    const resp = await textract.send(new GetDocumentTextDetectionCommand({
      JobId: jobId,
      NextToken: nextToken,
    }));
    nextToken = resp.NextToken;
    pageCount = Math.max(pageCount, resp.DocumentMetadata?.Pages || 0);
    for (const block of resp.Blocks ?? []) {
      if (block.BlockType !== "LINE" || !block.Text) continue;
      const page = block.Page || 1;
      const prev = pages.get(page) || "";
      pages.set(page, prev ? `${prev}\n${block.Text}` : block.Text);
    }
  } while (nextToken);

  const items = [];
  const combinedParts = [];
  for (const [page, text] of pages.entries()) {
    const clipped = text.slice(0, MAX_TEXT);
    combinedParts.push(clipped);
    items.push({
      pk: `DOC#${s3Key}`,
      sk: `PAGE#${String(page).padStart(5, "0")}`,
      s3Key,
      folder: folderFromKey(s3Key),
      filename: filenameFromKey(s3Key),
      page,
      text: clipped,
      textLower: clipped.toLowerCase(),
    });
  }
  await batchWrite(items);

  const combined = combinedParts.join("\n");
  const counts = countTerms(combined);
  const topWords = topWordsFromCounts(counts, TOP_WORDS_N);
  const description = await describeDocument(combined);

  await incrementCorpus(counts);
  await putMeta(s3Key, {
    status: "READY",
    jobId,
    pageCount: pageCount || pages.size,
    pagesIndexed: pages.size,
    description,
    topWords,
  });
}

async function describeDocument(text) {
  try {
    return await summarizeText(text);
  } catch (err) {
    console.warn("summarizeText failed", err?.message || err);
    const trimmed = String(text || "").replace(/\s+/g, " ").trim();
    if (trimmed.length < MIN_TEXT_CHARS) return EMPTY_OCR_DESCRIPTION;
    return trimmed.slice(0, 180);
  }
}

async function incrementCorpus(counts) {
  let existing = [];
  try {
    const got = await ddb.send(new GetCommand({
      TableName: INDEX_TABLE,
      Key: { pk: VOCAB_PK, sk: CORPUS_SK },
    }));
    existing = got.Item?.terms || [];
  } catch (err) {
    console.warn("corpus get failed", err?.message || err);
  }
  const terms = mergeCorpusTerms(existing, counts);
  await ddb.send(new PutCommand({
    TableName: INDEX_TABLE,
    Item: {
      pk: VOCAB_PK,
      sk: CORPUS_SK,
      terms,
      updatedAt: new Date().toISOString(),
    },
  }));
}

async function discardFailedUpload(s3Key, jobId) {
  await deleteObject(s3Key);
  const keys = [];
  if (s3Key) {
    const items = await queryDocItems(s3Key);
    for (const it of items) keys.push({ pk: it.pk, sk: it.sk });
    const metaJob = items.find((it) => it.sk === "META")?.jobId;
    if (metaJob) keys.push({ pk: `JOB#${metaJob}`, sk: "META" });
  }
  if (jobId) keys.push({ pk: `JOB#${jobId}`, sk: "META" });
  await batchDelete(dedupeKeys(keys));
}

async function deleteObject(key) {
  if (!DOCS_BUCKET || !key) return;
  await s3.send(new DeleteObjectCommand({ Bucket: DOCS_BUCKET, Key: key }));
}

async function queryDocItems(key) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const resp = await ddb.send(new QueryCommand({
      TableName: INDEX_TABLE,
      KeyConditionExpression: "pk = :pk",
      ExpressionAttributeValues: { ":pk": `DOC#${key}` },
      ExclusiveStartKey,
    }));
    items.push(...(resp.Items ?? []));
    ExclusiveStartKey = resp.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

function dedupeKeys(keys) {
  const seen = new Set();
  return keys.filter((key) => {
    const id = `${key.pk}\0${key.sk}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function batchDelete(keys) {
  for (let i = 0; i < keys.length; i += 25) {
    const chunk = keys.slice(i, i + 25);
    await ddb.send(new BatchWriteCommand({
      RequestItems: {
        [INDEX_TABLE]: chunk.map((Key) => ({ DeleteRequest: { Key } })),
      },
    }));
  }
}

async function putMeta(s3Key, extra) {
  if (!s3Key) return;
  await ddb.send(new PutCommand({
    TableName: INDEX_TABLE,
    Item: {
      pk: `DOC#${s3Key}`,
      sk: "META",
      s3Key,
      folder: folderFromKey(s3Key),
      filename: filenameFromKey(s3Key),
      updatedAt: new Date().toISOString(),
      ...extra,
    },
  }));
}

async function batchWrite(items) {
  for (let i = 0; i < items.length; i += 25) {
    const chunk = items.slice(i, i + 25);
    await ddb.send(new BatchWriteCommand({
      RequestItems: {
        [INDEX_TABLE]: chunk.map((Item) => ({ PutRequest: { Item } })),
      },
    }));
  }
}

async function objectExists(key) {
  if (!DOCS_BUCKET || !key) return true;
  try {
    await s3.send(new HeadObjectCommand({ Bucket: DOCS_BUCKET, Key: key }));
    return true;
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    const name = err?.name || "";
    if (status === 404 || name === "NotFound" || name === "NoSuchKey" || name === "NotFoundError") {
      return false;
    }
    console.warn("headObject failed, indexing anyway", key, err?.message || err);
    return true;
  }
}
