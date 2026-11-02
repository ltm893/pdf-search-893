"use strict";

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { estimateIngestBatch } from "./cost.mjs";
import {
  completeParts,
  EXTRACT_TTL_SECONDS,
  extractBatchTime,
  extractObjectKey,
  extractSecondsRemaining,
  parseExtractKey,
  isImageContentType,
  partNumbersFromBody,
  safeDocsKey,
  safeExtractKey,
} from "./keys.mjs";

const s3 = new S3Client({});
const DOCS_BUCKET = process.env.DOCS_BUCKET;
const EXTRACTS_BUCKET = process.env.EXTRACTS_BUCKET;
const PUT_EXPIRES = 900;
const START_OCR_FUNCTION_NAME = process.env.START_OCR_FUNCTION_NAME || "";

let lambdaClient;
function lambda() {
  if (!lambdaClient) lambdaClient = new LambdaClient({});
  return lambdaClient;
}

export const handler = async (event) => {
  try {
    const method = event.httpMethod;
    const resource = event.resource || event.path || "";
    const body = parseBody(event.body);

    if (method === "GET" && resource.endsWith("/extracts")) {
      const key = event.queryStringParameters?.key ?? "";
      if (!String(key).trim()) return await listExtracts();
      return await signExtractGet(key);
    }
    if (method === "POST" && resource.endsWith("/extracts")) {
      return await presignExtract(body);
    }
    if (method === "DELETE" && resource.endsWith("/extracts")) {
      return await deleteExtract(event.queryStringParameters?.key);
    }
    if (method === "DELETE" && resource.endsWith("/uploads")) {
      return await deletePdf(event.queryStringParameters?.key);
    }
    if (method === "POST" && resource === "/uploads") {
      return await initiateUpload(body);
    }
    if (method === "POST" && resource.endsWith("/uploads/parts")) {
      return await signParts(body);
    }
    if (method === "POST" && resource.endsWith("/uploads/complete")) {
      return await completeUpload(body);
    }
    if (method === "POST" && resource.endsWith("/uploads/estimate")) {
      return estimateUpload(body);
    }
    if (method === "POST" && resource.endsWith("/uploads/ocr")) {
      return await startHeldOcr(body);
    }
    if (method === "POST" && resource.endsWith("/uploads/abort")) {
      return await abortUpload(body);
    }
    return respond(404, { error: "Not found" });
  } catch (err) {
    const status = Number(err.statusCode) || 500;
    if (status >= 500) console.error(err);
    return respond(status, { error: err.message || "Error" });
  }
};

function parseBody(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("invalid JSON");
    err.statusCode = 400;
    throw err;
  }
}

async function presignExtract(body) {
  if (!EXTRACTS_BUCKET) {
    const err = new Error("extracts bucket is not configured");
    err.statusCode = 500;
    throw err;
  }
  const sourceKey = safeDocsKey(body.sourceKey, { requirePdf: true });
  const contentType = body.contentType || "image/jpeg";
  if (!isImageContentType(contentType)) {
    const err = new Error("contentType must be an image");
    err.statusCode = 400;
    throw err;
  }
  const key = extractObjectKey(sourceKey, body.page, extractBatchTime(body.batch));
  const putUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: EXTRACTS_BUCKET,
      Key: key,
      ContentType: contentType,
    }),
    { expiresIn: PUT_EXPIRES }
  );
  const getUrl = await signExtractGetUrl(key, EXTRACT_TTL_SECONDS);
  const page = Math.floor(Number(body.page));
  return respond(200, {
    url: putUrl,
    getUrl,
    key,
    contentType,
    sourceKey,
    page,
    expiresIn: EXTRACT_TTL_SECONDS,
  });
}

async function listExtracts() {
  if (!EXTRACTS_BUCKET) {
    const err = new Error("extracts bucket is not configured");
    err.statusCode = 500;
    throw err;
  }
  const extracts = [];
  let ContinuationToken;
  do {
    const resp = await s3.send(new ListObjectsV2Command({
      Bucket: EXTRACTS_BUCKET,
      ContinuationToken,
    }));
    for (const obj of resp.Contents || []) {
      const parsed = parseExtractKey(obj.Key);
      if (!parsed) continue;
      if (extractSecondsRemaining(obj.LastModified) === 0) continue;
      extracts.push({
        key: parsed.key,
        folder: parsed.folder,
        filename: parsed.filename,
        page: parsed.page,
        stamp: parsed.stamp,
        createdAt: obj.LastModified?.toISOString?.() || parsed.createdAt,
      });
    }
    ContinuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined;
  } while (ContinuationToken);
  extracts.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return respond(200, { extracts });
}

async function deleteExtract(rawKey) {
  if (!EXTRACTS_BUCKET) {
    const err = new Error("extracts bucket is not configured");
    err.statusCode = 500;
    throw err;
  }
  const key = safeExtractKey(decodeURIComponent(rawKey ?? ""));
  await s3.send(new DeleteObjectCommand({ Bucket: EXTRACTS_BUCKET, Key: key }));
  return respond(200, { key, deleted: true });
}

async function signExtractGet(rawKey) {
  if (!EXTRACTS_BUCKET) {
    const err = new Error("extracts bucket is not configured");
    err.statusCode = 500;
    throw err;
  }
  const key = safeExtractKey(decodeURIComponent(rawKey || ""));
  let head;
  try {
    head = await s3.send(new HeadObjectCommand({ Bucket: EXTRACTS_BUCKET, Key: key }));
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === "NotFound" || err?.name === "NoSuchKey") {
      const missing = new Error("extract not found");
      missing.statusCode = 404;
      throw missing;
    }
    throw err;
  }
  const expiresIn = extractSecondsRemaining(head.LastModified);
  if (expiresIn === 0) {
    await s3.send(new DeleteObjectCommand({ Bucket: EXTRACTS_BUCKET, Key: key }));
    const missing = new Error("extract not found");
    missing.statusCode = 404;
    throw missing;
  }
  const ttl = expiresIn ?? EXTRACT_TTL_SECONDS;
  const getUrl = await signExtractGetUrl(key, ttl);
  return respond(200, { url: getUrl, key, expiresIn: ttl });
}

async function signExtractGetUrl(key, expiresIn) {
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: EXTRACTS_BUCKET,
      Key: key,
    }),
    { expiresIn }
  );
}

async function deletePdf(rawKey) {
  const key = safeDocsKey(decodeURIComponent(rawKey ?? ""), { requirePdf: true });
  await s3.send(new DeleteObjectCommand({
    Bucket: DOCS_BUCKET,
    Key: key,
  }));
  return respond(200, { key, deleted: true });
}

async function initiateUpload(body) {
  const key = safeDocsKey(body.key, { requirePdf: true });
  const contentType = body.contentType || "application/pdf";
  const started = await s3.send(new CreateMultipartUploadCommand({
    Bucket: DOCS_BUCKET,
    Key: key,
    ContentType: contentType,
    Metadata: { "ocr-hold": "1" },
  }));
  return respond(200, { key, uploadId: started.UploadId, contentType });
}

async function signParts(body) {
  const key = safeDocsKey(body.key, { requirePdf: true });
  const uploadId = String(body.uploadId || "");
  if (!uploadId) {
    const err = new Error("uploadId is required");
    err.statusCode = 400;
    throw err;
  }
  const partNumbers = partNumbersFromBody(body);
  if (!partNumbers.length) {
    const err = new Error("partNumber is required");
    err.statusCode = 400;
    throw err;
  }
  const urls = [];
  for (const partNumber of partNumbers) {
    const url = await getSignedUrl(
      s3,
      new UploadPartCommand({
        Bucket: DOCS_BUCKET,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: PUT_EXPIRES }
    );
    urls.push({ partNumber, url });
  }
  return respond(200, { key, uploadId, urls });
}

async function completeUpload(body) {
  const key = safeDocsKey(body.key, { requirePdf: true });
  const uploadId = String(body.uploadId || "");
  const incoming = Array.isArray(body.parts) ? body.parts : [];
  if (!uploadId || !incoming.length) {
    const err = new Error("uploadId and parts are required");
    err.statusCode = 400;
    throw err;
  }
  const parts = completeParts(incoming);
  if (!parts.length) {
    const err = new Error("parts must include partNumber and etag");
    err.statusCode = 400;
    throw err;
  }
  await s3.send(new CompleteMultipartUploadCommand({
    Bucket: DOCS_BUCKET,
    Key: key,
    UploadId: uploadId,
    MultipartUpload: { Parts: parts },
  }));
  return respond(200, { key, uploadId, completed: true });
}

function estimateUpload(body) {
  const incoming = Array.isArray(body.items) ? body.items : [];
  if (!incoming.length) {
    const err = new Error("items are required");
    err.statusCode = 400;
    throw err;
  }
  const items = incoming.map((item) => ({
    key: safeDocsKey(item?.key, { requirePdf: true }),
    pages: item?.pages,
  }));
  return respond(200, estimateIngestBatch(items));
}

async function startHeldOcr(body) {
  const incoming = Array.isArray(body.keys) ? body.keys : [];
  if (!incoming.length) {
    const err = new Error("keys are required");
    err.statusCode = 400;
    throw err;
  }
  if (!START_OCR_FUNCTION_NAME) {
    const err = new Error("OCR start is not configured");
    err.statusCode = 500;
    throw err;
  }
  const keys = incoming.map((key) => safeDocsKey(key, { requirePdf: true }));
  const resp = await lambda().send(new InvokeCommand({
    FunctionName: START_OCR_FUNCTION_NAME,
    Payload: Buffer.from(JSON.stringify({ s3Keys: keys, start: true })),
  }));
  if (resp.FunctionError) {
    const err = new Error("OCR start failed");
    err.statusCode = 502;
    throw err;
  }
  const payload = JSON.parse(new TextDecoder().decode(resp.Payload || new Uint8Array()));
  return respond(200, { keys, ...payload });
}

async function abortUpload(body) {
  const key = safeDocsKey(body.key, { requirePdf: true });
  const uploadId = String(body.uploadId || "");
  if (!uploadId) {
    const err = new Error("uploadId is required");
    err.statusCode = 400;
    throw err;
  }
  await s3.send(new AbortMultipartUploadCommand({
    Bucket: DOCS_BUCKET,
    Key: key,
    UploadId: uploadId,
  }));
  return respond(200, { key, uploadId, aborted: true });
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
