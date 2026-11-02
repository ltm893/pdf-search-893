import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mockClient } from "aws-sdk-client-mock";
import {
  S3Client,
  CreateMultipartUploadCommand,
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";

process.env.AWS_REGION = "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
delete process.env.AWS_PROFILE;
delete process.env.AWS_SESSION_TOKEN;
process.env.AWS_EC2_METADATA_DISABLED = "true";
process.env.DOCS_BUCKET = "docs-bucket";
process.env.EXTRACTS_BUCKET = "extracts-bucket";
process.env.START_OCR_FUNCTION_NAME = "start-ocr";

const s3Mock = mockClient(S3Client);
const lambdaMock = mockClient(LambdaClient);

let handler;
before(async () => {
  ({ handler } = await import("./handler.mjs"));
});

test("multipart upload creates, signs a part, and completes", async () => {
  s3Mock.reset();
  s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "upload-1" });
  s3Mock.on(CompleteMultipartUploadCommand).resolves({});

  const created = await handler({
    httpMethod: "POST",
    resource: "/uploads",
    body: { key: "BOX006/record.pdf", contentType: "application/pdf" },
  });
  assert.equal(created.statusCode, 200);
  assert.deepEqual(JSON.parse(created.body), {
    key: "BOX006/record.pdf",
    uploadId: "upload-1",
    contentType: "application/pdf",
  });
  const createInput = s3Mock.commandCalls(CreateMultipartUploadCommand)[0].args[0].input;
  assert.equal(createInput.Bucket, "docs-bucket");
  assert.equal(createInput.Key, "BOX006/record.pdf");
  assert.equal(createInput.Metadata["ocr-hold"], "1");

  const parts = await handler({
    httpMethod: "POST",
    resource: "/uploads/parts",
    body: { key: "BOX006/record.pdf", uploadId: "upload-1", partNumbers: [1] },
  });
  const signed = JSON.parse(parts.body);
  assert.equal(parts.statusCode, 200);
  assert.equal(signed.urls.length, 1);
  assert.equal(signed.urls[0].partNumber, 1);
  const partUrl = new URL(signed.urls[0].url);
  assert.equal(partUrl.hostname, "docs-bucket.s3.us-east-1.amazonaws.com");
  assert.equal(partUrl.searchParams.get("uploadId"), "upload-1");
  assert.equal(partUrl.searchParams.get("partNumber"), "1");
  assert.equal(partUrl.searchParams.get("X-Amz-Expires"), "900");

  const done = await handler({
    httpMethod: "POST",
    resource: "/uploads/complete",
    body: {
      key: "BOX006/record.pdf",
      uploadId: "upload-1",
      parts: [{ partNumber: 1, etag: "abc" }],
    },
  });
  assert.equal(done.statusCode, 200);
  assert.equal(JSON.parse(done.body).completed, true);
  const completeInput = s3Mock.commandCalls(CompleteMultipartUploadCommand)[0].args[0].input;
  assert.equal(completeInput.UploadId, "upload-1");
  assert.deepEqual(completeInput.MultipartUpload.Parts, [
    { PartNumber: 1, ETag: '"abc"' },
  ]);
});

test("POST /uploads/abort stops the multipart upload", async () => {
  s3Mock.reset();
  s3Mock.on(AbortMultipartUploadCommand).resolves({});

  const aborted = await handler({
    httpMethod: "POST",
    resource: "/uploads/abort",
    body: { key: "BOX006/record.pdf", uploadId: "upload-1" },
  });
  assert.equal(aborted.statusCode, 200);
  assert.deepEqual(JSON.parse(aborted.body), {
    key: "BOX006/record.pdf",
    uploadId: "upload-1",
    aborted: true,
  });
  const input = s3Mock.commandCalls(AbortMultipartUploadCommand)[0].args[0].input;
  assert.equal(input.Bucket, "docs-bucket");
  assert.equal(input.Key, "BOX006/record.pdf");
  assert.equal(input.UploadId, "upload-1");

  s3Mock.reset();
  const missing = await handler({
    httpMethod: "POST",
    resource: "/uploads/abort",
    body: { key: "BOX006/record.pdf" },
  });
  assert.equal(missing.statusCode, 400);
  assert.equal(s3Mock.commandCalls(AbortMultipartUploadCommand).length, 0);
});

const PAGE_KEY = "BOX002/0002_record-p10-20261007T191250Z.jpg";
const NEWER_KEY = "BOX004/0005-p40-20261007T200000Z.jpg";

test("GET /extracts lists saved pages and skips expired or unparsed keys", async () => {
  s3Mock.reset();
  s3Mock.on(ListObjectsV2Command).callsFake((input) => {
    if (!input.ContinuationToken) {
      return {
        Contents: [
          { Key: "BOX002/notes.txt", LastModified: new Date() },
          {
            Key: "BOX002/old-p1-20260901T000000Z.jpg",
            LastModified: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
          },
          { Key: PAGE_KEY, LastModified: new Date(Date.now() - 2 * 60 * 60 * 1000) },
        ],
        IsTruncated: true,
        NextContinuationToken: "next",
      };
    }
    return {
      Contents: [{ Key: NEWER_KEY, LastModified: new Date(Date.now() - 60 * 60 * 1000) }],
      IsTruncated: false,
    };
  });

  const listed = await handler({ httpMethod: "GET", resource: "/extracts" });
  assert.equal(listed.statusCode, 200);
  const body = JSON.parse(listed.body);
  assert.deepEqual(body.extracts.map((item) => item.key), [NEWER_KEY, PAGE_KEY]);
  assert.equal(body.extracts[0].page, 40);
  assert.equal(body.extracts[0].folder, "BOX004");
  assert.equal(body.extracts[1].filename, "0002_record.pdf");
});

test("GET /extracts?key= signs the time left and deletes an expired extract", async () => {
  s3Mock.reset();
  s3Mock.on(HeadObjectCommand).resolves({
    LastModified: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
  });
  const fresh = await handler({
    httpMethod: "GET",
    resource: "/extracts",
    queryStringParameters: { key: PAGE_KEY },
  });
  assert.equal(fresh.statusCode, 200);
  const freshBody = JSON.parse(fresh.body);
  const expires = Number(new URL(freshBody.url).searchParams.get("X-Amz-Expires"));
  assert.ok(Math.abs(expires - 24 * 60 * 60) <= 2, `expires ${expires}`);
  assert.equal(s3Mock.commandCalls(DeleteObjectCommand).length, 0);

  s3Mock.reset();
  s3Mock.on(HeadObjectCommand).resolves({
    LastModified: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
  });
  s3Mock.on(DeleteObjectCommand).resolves({});
  const expired = await handler({
    httpMethod: "GET",
    resource: "/extracts",
    queryStringParameters: { key: PAGE_KEY },
  });
  assert.equal(expired.statusCode, 404);
  assert.equal(s3Mock.commandCalls(DeleteObjectCommand)[0].args[0].input.Key, PAGE_KEY);
});

test("DELETE /extracts removes one page and rejects a missing or non-image key", async () => {
  s3Mock.reset();
  s3Mock.on(DeleteObjectCommand).resolves({});
  const removed = await handler({
    httpMethod: "DELETE",
    resource: "/extracts",
    queryStringParameters: { key: PAGE_KEY },
  });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(JSON.parse(removed.body), { key: PAGE_KEY, deleted: true });
  assert.equal(s3Mock.commandCalls(DeleteObjectCommand)[0].args[0].input.Bucket, "extracts-bucket");

  const missing = await handler({ httpMethod: "DELETE", resource: "/extracts" });
  assert.equal(missing.statusCode, 400);

  const pdf = await handler({
    httpMethod: "DELETE",
    resource: "/extracts",
    queryStringParameters: { key: "BOX002/0002_record.pdf" },
  });
  assert.equal(pdf.statusCode, 400);
});

test("POST /extracts signs the first GET URL for 7 days", async () => {
  s3Mock.reset();
  const created = await handler({
    httpMethod: "POST",
    resource: "/extracts",
    body: { sourceKey: "BOX002/0002_record.pdf", page: 10, contentType: "image/jpeg" },
  });
  assert.equal(created.statusCode, 200);
  const body = JSON.parse(created.body);
  assert.equal(body.expiresIn, 7 * 24 * 60 * 60);
  assert.equal(body.page, 10);
  assert.match(body.key, /^BOX002\/0002_record-p10-\d{8}T\d{6}Z\.jpg$/);
  assert.equal(new URL(body.getUrl).searchParams.get("X-Amz-Expires"), String(7 * 24 * 60 * 60));
  assert.equal(new URL(body.getUrl).hostname, "extracts-bucket.s3.us-east-1.amazonaws.com");

  const batched = await handler({
    httpMethod: "POST",
    resource: "/extracts",
    body: {
      sourceKey: "BOX005/0003.pdf",
      page: 4,
      contentType: "image/jpeg",
      batch: new Date().toISOString(),
    },
  });
  assert.equal(batched.statusCode, 200);
  assert.match(JSON.parse(batched.body).key, /^BOX005\/0003-p4-\d{8}T\d{6}Z\.jpg$/);
});

test("POST /uploads/estimate prices Textract pages and a Nova Lite ceiling", async () => {
  const res = await handler({
    httpMethod: "POST",
    resource: "/uploads/estimate",
    body: { items: [{ key: "BOX012/0003.pdf", pages: 12 }] },
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.pages, 12);
  assert.equal(body.textractUsd, 0.018);
  assert.equal(body.items[0].key, "BOX012/0003.pdf");
  assert.ok(body.totalUsd > body.textractUsd);
});

test("POST /uploads/ocr asks startOcr to begin a held upload", async () => {
  lambdaMock.reset();
  lambdaMock.on(InvokeCommand).resolves({
    Payload: Buffer.from(JSON.stringify({
      started: [{ key: "BOX012/0003.pdf", jobId: "job-1" }],
      skipped: [],
      failed: [],
    })),
  });
  const res = await handler({
    httpMethod: "POST",
    resource: "/uploads/ocr",
    body: { keys: ["BOX012/0003.pdf"] },
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.started[0].jobId, "job-1");
  const input = lambdaMock.commandCalls(InvokeCommand)[0].args[0].input;
  assert.equal(input.FunctionName, "start-ocr");
  assert.deepEqual(JSON.parse(Buffer.from(input.Payload).toString()), {
    s3Keys: ["BOX012/0003.pdf"],
    start: true,
  });
});
