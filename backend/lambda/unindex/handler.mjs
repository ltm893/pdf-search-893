"use strict";

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, HeadObjectCommand } from "@aws-sdk/client-s3";
import { isPdf, keysFromEvent, shouldIgnore } from "./events.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const INDEX_TABLE = process.env.INDEX_TABLE;
const DOCS_BUCKET = process.env.DOCS_BUCKET;

export const handler = async (event) => {
  const keys = keysFromEvent(event);
  const removed = [];
  const skipped = [];

  for (const key of keys) {
    if (!isPdf(key) || shouldIgnore(key)) {
      skipped.push(key);
      continue;
    }
    if (await objectStillExists(key)) {
      skipped.push(key);
      continue;
    }
    const deleted = await unindexKey(key);
    removed.push({ key, deleted });
  }

  return { removed, skipped };
};

async function objectStillExists(key) {
  if (!DOCS_BUCKET) return false;
  try {
    await s3.send(new HeadObjectCommand({ Bucket: DOCS_BUCKET, Key: key }));
    return true;
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    const name = err?.name || "";
    if (status === 404 || status === 403 || name === "NotFound" || name === "NoSuchKey" || name === "Forbidden" || name === "AccessDenied" || name === "NotFoundError") {
      return false;
    }
    throw err;
  }
}

async function unindexKey(key) {
  const items = await queryDocItems(key);
  const meta = items.find((it) => it.sk === "META");
  const jobId = meta?.jobId;
  const toDelete = items.map((it) => ({ pk: it.pk, sk: it.sk }));
  if (jobId) toDelete.push({ pk: `JOB#${jobId}`, sk: "META" });
  await batchDelete(toDelete);
  console.log("unindexed", key, toDelete.length);
  return toDelete.length;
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

