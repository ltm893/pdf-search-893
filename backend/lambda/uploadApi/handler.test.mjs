import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mockClient } from "aws-sdk-client-mock";
import {
  S3Client,
  CreateMultipartUploadCommand,
  CompleteMultipartUploadCommand,
} from "@aws-sdk/client-s3";

process.env.AWS_REGION = "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
delete process.env.AWS_PROFILE;
delete process.env.AWS_SESSION_TOKEN;
process.env.AWS_EC2_METADATA_DISABLED = "true";
process.env.DOCS_BUCKET = "docs-bucket";

const s3Mock = mockClient(S3Client);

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
