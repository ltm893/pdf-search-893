"use strict";

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  completeParts,
  extractObjectKey,
  isImageContentType,
  partNumbersFromBody,
  safeDocsKey,
  safeExtractKey,
} from "./keys.mjs";

const s3 = new S3Client({});
const DOCS_BUCKET = process.env.DOCS_BUCKET;
const EXTRACTS_BUCKET = process.env.EXTRACTS_BUCKET;
const PUT_EXPIRES = 900;
const GET_EXPIRES = 7 * 24 * 60 * 60;

export const handler = async (event) => {
  try {
    const method = event.httpMethod;
    const resource = event.resource || event.path || "";
    const body = parseBody(event.body);

    if (method === "GET" && resource.endsWith("/extracts")) {
      const key = event.queryStringParameters?.key ?? "";
      return await signExtractGet(key);
    }
    if (method === "POST" && resource.endsWith("/extracts")) {
      return await presignExtract(body);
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
  const key = extractObjectKey(sourceKey, body.page);
  const putUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: EXTRACTS_BUCKET,
      Key: key,
      ContentType: contentType,
    }),
    { expiresIn: PUT_EXPIRES }
  );
  const getUrl = await signExtractGetUrl(key);
  const page = Math.floor(Number(body.page));
  return respond(200, {
    url: putUrl,
    getUrl,
    key,
    contentType,
    sourceKey,
    page,
    expiresIn: GET_EXPIRES,
  });
}

async function signExtractGet(rawKey) {
  if (!EXTRACTS_BUCKET) {
    const err = new Error("extracts bucket is not configured");
    err.statusCode = 500;
    throw err;
  }
  const key = safeExtractKey(decodeURIComponent(rawKey || ""));
  try {
    await s3.send(new HeadObjectCommand({ Bucket: EXTRACTS_BUCKET, Key: key }));
  } catch (err) {
    const status = err?.$metadata?.httpStatusCode;
    if (status === 404 || err?.name === "NotFound" || err?.name === "NoSuchKey") {
      const missing = new Error("extract not found");
      missing.statusCode = 404;
      throw missing;
    }
    throw err;
  }
  const getUrl = await signExtractGetUrl(key);
  return respond(200, { url: getUrl, key, expiresIn: GET_EXPIRES });
}

async function signExtractGetUrl(key) {
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: EXTRACTS_BUCKET,
      Key: key,
    }),
    { expiresIn: GET_EXPIRES }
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
