"use strict";

import { TextractClient, StartDocumentTextDetectionCommand } from "@aws-sdk/client-textract";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  docPk,
  filenameFromKey,
  folderFromKey,
  isPdf,
  jobTagFromKey,
  keysFromEvent,
  shouldIgnore,
} from "./events.mjs";

const textract = new TextractClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const DOCS_BUCKET = process.env.DOCS_BUCKET;
const TEXTRACT_TOPIC_ARN = process.env.TEXTRACT_TOPIC_ARN;
const TEXTRACT_ROLE_ARN = process.env.TEXTRACT_ROLE_ARN;
const INDEX_TABLE = process.env.INDEX_TABLE;

export const handler = async (event) => {
  const keys = keysFromEvent(event);
  const started = [];
  const skipped = [];
  const failed = [];

  for (const key of keys) {
    if (!isPdf(key) || shouldIgnore(key)) {
      skipped.push(key);
      continue;
    }
    const existing = await ddb.send(new GetCommand({
      TableName: INDEX_TABLE,
      Key: { pk: docPk(key), sk: "META" },
    }));
    const status = existing.Item?.status;
    if (status === "READY" || status === "OCR_STARTED") {
      skipped.push(key);
      continue;
    }

    try {
      const job = await textract.send(new StartDocumentTextDetectionCommand({
        DocumentLocation: { S3Object: { Bucket: DOCS_BUCKET, Name: key } },
        NotificationChannel: {
          SNSTopicArn: TEXTRACT_TOPIC_ARN,
          RoleArn: TEXTRACT_ROLE_ARN,
        },
        JobTag: jobTagFromKey(key),
      }));

      const now = new Date().toISOString();
      await ddb.send(new PutCommand({
        TableName: INDEX_TABLE,
        Item: {
          pk: docPk(key),
          sk: "META",
          s3Key: key,
          folder: folderFromKey(key),
          filename: filenameFromKey(key),
          status: "OCR_STARTED",
          jobId: job.JobId,
          updatedAt: now,
        },
      }));
      await ddb.send(new PutCommand({
        TableName: INDEX_TABLE,
        Item: {
          pk: `JOB#${job.JobId}`,
          sk: "META",
          s3Key: key,
          jobId: job.JobId,
          updatedAt: now,
        },
      }));
      started.push({ key, jobId: job.JobId });
    } catch (err) {
      console.error("OCR start failed", key, err);
      failed.push({ key, error: err?.name || "Error", message: err?.message || String(err) });
    }
  }

  return { started, skipped, failed };
};
