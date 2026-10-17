"use strict";

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, GetCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { safeDocsKey } from "./keys.mjs";
import { foldersFromQuery, rankSuggestions, snippet } from "./query.mjs";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const INDEX_TABLE = process.env.INDEX_TABLE;
const DOCS_BUCKET = process.env.DOCS_BUCKET;
const MAX_HITS = 40;
const MAX_SUGGEST = 10;
const VOCAB_PK = "VOCAB";
const CORPUS_SK = "CORPUS";

export const handler = async (event) => {
  try {
    const method = event.httpMethod;
    const resource = event.resource || event.path || "";

    if (method === "GET" && resource.endsWith("/documents")) {
      const key = safeDocsKey(decodeURIComponent(event.queryStringParameters?.key ?? ""));
      const url = await getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: DOCS_BUCKET, Key: key }),
        { expiresIn: 3600 }
      );
      return respond(200, { url, key, filename: key.split("/").pop() });
    }

    if (method === "GET" && resource.endsWith("/suggest")) {
      const q = (event.queryStringParameters?.q ?? "").trim();
      const suggestions = await suggestTerms(q);
      return respond(200, { query: q, suggestions });
    }

    if (method === "GET") {
      const q = (event.queryStringParameters?.q ?? "").trim();
      if (!q) {
        const documents = await listDocuments();
        return respond(200, { documents, query: "" });
      }
      const folders = foldersFromQuery(event);
      const hits = await searchPages(q, folders);
      return respond(200, { query: q, hits, boxes: folders });
    }

    return respond(404, { error: "Not found" });
  } catch (err) {
    const status = Number(err.statusCode) || 500;
    if (status >= 500) console.error(err);
    return respond(status, { error: err.message });
  }
};

async function listDocuments() {
  const items = [];
  let ExclusiveStartKey;
  do {
    const resp = await ddb.send(new ScanCommand({
      TableName: INDEX_TABLE,
      FilterExpression: "sk = :meta AND begins_with(pk, :doc)",
      ExpressionAttributeValues: { ":meta": "META", ":doc": "DOC#" },
      ExclusiveStartKey,
    }));
    items.push(...(resp.Items ?? []));
    ExclusiveStartKey = resp.LastEvaluatedKey;
  } while (ExclusiveStartKey);

  return items
    .filter((it) => it.status !== "OCR_FAILED")
    .map((it) => ({
      key: it.s3Key,
      folder: it.folder || folderFromKey(it.s3Key || ""),
      filename: it.filename,
      status: it.status,
      pageCount: it.pageCount || 0,
      description: it.description || "",
      topWords: it.topWords || [],
    }))
    .sort((a, b) => `${a.folder}/${a.filename}`.localeCompare(`${b.folder}/${b.filename}`));
}

async function suggestTerms(query) {
  const got = await ddb.send(new GetCommand({
    TableName: INDEX_TABLE,
    Key: { pk: VOCAB_PK, sk: CORPUS_SK },
  }));
  return rankSuggestions(got.Item?.terms || [], query, MAX_SUGGEST);
}

async function searchPages(query, folders) {
  const needle = query.toLowerCase();
  const want = new Set((folders || []).map((name) => String(name || "").trim()).filter(Boolean));
  const grouped = new Map();
  let raw = 0;
  const rawCap = want.size ? Number.POSITIVE_INFINITY : MAX_HITS * 3;
  let ExclusiveStartKey;
  do {
    const resp = await ddb.send(new ScanCommand({
      TableName: INDEX_TABLE,
      FilterExpression: "begins_with(sk, :page) AND contains(textLower, :q)",
      ExpressionAttributeValues: { ":page": "PAGE#", ":q": needle },
      ExclusiveStartKey,
    }));
    for (const it of resp.Items ?? []) {
      raw += 1;
      const key = it.s3Key;
      const folder = it.folder || folderFromKey(key);
      if (want.size && !want.has(folder)) continue;
      if (!grouped.has(key)) {
        grouped.set(key, {
          key,
          folder,
          filename: it.filename || filenameFromKey(key),
          matches: [],
        });
      }
      const doc = grouped.get(key);
      if (doc.matches.length >= 3) continue;
      doc.matches.push({
        page: it.page,
        snippet: snippet(it.text || "", needle),
      });
    }
    ExclusiveStartKey = resp.LastEvaluatedKey;
  } while (ExclusiveStartKey && grouped.size < MAX_HITS && raw < rawCap);

  return [...grouped.values()].slice(0, MAX_HITS);
}

function folderFromKey(key) {
  const part = (key.split("/")[0] || "").trim();
  return part || "ROOT";
}

function filenameFromKey(key) {
  return key.split("/").pop() || key;
}

function respond(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization,Content-Type",
    },
    body: JSON.stringify(body),
  };
}
