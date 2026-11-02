import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mockClient } from "aws-sdk-client-mock";
import { TextractClient, StartDocumentTextDetectionCommand } from "@aws-sdk/client-textract";
import { S3Client, DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";

process.env.AWS_REGION = "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
delete process.env.AWS_PROFILE;
delete process.env.AWS_SESSION_TOKEN;
process.env.AWS_EC2_METADATA_DISABLED = "true";
process.env.DOCS_BUCKET = "docs-bucket";
process.env.INDEX_TABLE = "IndexTable";
process.env.TEXTRACT_TOPIC_ARN = "arn:aws:sns:us-east-1:123456789012:textract";
process.env.TEXTRACT_ROLE_ARN = "arn:aws:iam::123456789012:role/textract";

const textractMock = mockClient(TextractClient);
const s3Mock = mockClient(S3Client);
const ddbMock = mockClient(DynamoDBDocumentClient);

let handler;
before(async () => {
  ({ handler } = await import("./handler.mjs"));
});

const pdfEvent = { detail: { object: { key: "BOX006/record.pdf" } } };

test("a new PDF starts Textract and records OCR_STARTED", async () => {
  textractMock.reset();
  ddbMock.reset();
  s3Mock.reset();
  ddbMock.on(GetCommand).resolves({});
  s3Mock.on(HeadObjectCommand).resolves({ Metadata: {} });
  textractMock.on(StartDocumentTextDetectionCommand).resolves({ JobId: "job-123" });
  ddbMock.on(PutCommand).resolves({});

  const out = await handler(pdfEvent);

  assert.deepEqual(out.started, [{ key: "BOX006/record.pdf", jobId: "job-123" }]);
  assert.deepEqual(out.skipped, []);
  assert.deepEqual(out.failed, []);

  const start = textractMock.commandCalls(StartDocumentTextDetectionCommand)[0].args[0].input;
  assert.equal(start.DocumentLocation.S3Object.Bucket, "docs-bucket");
  assert.equal(start.DocumentLocation.S3Object.Name, "BOX006/record.pdf");
  assert.equal(start.JobTag, "BOX006_record.pdf");
  assert.equal(start.NotificationChannel.SNSTopicArn, process.env.TEXTRACT_TOPIC_ARN);

  const items = ddbMock.commandCalls(PutCommand).map((call) => call.args[0].input.Item);
  const doc = items.find((item) => item.pk === "DOC#BOX006/record.pdf");
  const job = items.find((item) => item.pk === "JOB#job-123");
  assert.equal(doc.status, "OCR_STARTED");
  assert.equal(doc.folder, "BOX006");
  assert.equal(doc.filename, "record.pdf");
  assert.equal(doc.jobId, "job-123");
  assert.equal(job.s3Key, "BOX006/record.pdf");
  assert.equal(job.jobId, "job-123");
});

test("a Textract start error deletes the upload and writes no index row", async () => {
  textractMock.reset();
  ddbMock.reset();
  s3Mock.reset();
  ddbMock.on(GetCommand).resolves({});
  s3Mock.on(HeadObjectCommand).resolves({ Metadata: {} });
  textractMock.on(StartDocumentTextDetectionCommand).rejects(Object.assign(new Error("bad pdf"), {
    name: "UnsupportedDocumentException",
  }));
  s3Mock.on(DeleteObjectCommand).resolves({});
  ddbMock.on(BatchWriteCommand).resolves({});

  const out = await handler(pdfEvent);

  assert.deepEqual(out.started, []);
  assert.equal(out.failed.length, 1);
  assert.equal(out.failed[0].key, "BOX006/record.pdf");
  assert.equal(out.failed[0].error, "UnsupportedDocumentException");
  assert.equal(ddbMock.commandCalls(PutCommand).length, 0);
  const deleted = s3Mock.commandCalls(DeleteObjectCommand)[0].args[0].input;
  assert.equal(deleted.Bucket, "docs-bucket");
  assert.equal(deleted.Key, "BOX006/record.pdf");
  const keys = ddbMock.commandCalls(BatchWriteCommand)[0].args[0].input
    .RequestItems.IndexTable.map((row) => row.DeleteRequest.Key);
  assert.deepEqual(keys, [{ pk: "DOC#BOX006/record.pdf", sk: "META" }]);
});

test("a PDF already in OCR is not sent to Textract again", async () => {
  textractMock.reset();
  ddbMock.reset();
  ddbMock.on(GetCommand).resolves({ Item: { status: "OCR_STARTED" } });

  const out = await handler(pdfEvent);

  assert.deepEqual(out.started, []);
  assert.deepEqual(out.skipped, ["BOX006/record.pdf"]);
  assert.equal(textractMock.commandCalls(StartDocumentTextDetectionCommand).length, 0);
  assert.equal(ddbMock.commandCalls(PutCommand).length, 0);
});

test("a held upload waits for approval", async () => {
  textractMock.reset();
  ddbMock.reset();
  s3Mock.reset();
  ddbMock.on(GetCommand).resolves({});
  s3Mock.on(HeadObjectCommand).resolves({ Metadata: { "ocr-hold": "1" } });

  const out = await handler(pdfEvent);

  assert.deepEqual(out.skipped, ["BOX006/record.pdf"]);
  assert.equal(textractMock.commandCalls(StartDocumentTextDetectionCommand).length, 0);
});

test("an approved start reads a held upload", async () => {
  textractMock.reset();
  ddbMock.reset();
  s3Mock.reset();
  ddbMock.on(GetCommand).resolves({});
  textractMock.on(StartDocumentTextDetectionCommand).resolves({ JobId: "job-held" });
  ddbMock.on(PutCommand).resolves({});

  const out = await handler({ s3Keys: ["BOX006/record.pdf"], start: true });

  assert.deepEqual(out.started, [{ key: "BOX006/record.pdf", jobId: "job-held" }]);
  assert.equal(s3Mock.commandCalls(HeadObjectCommand).length, 0);
});

test("a PDF that is already READY is not sent to Textract again", async () => {
  textractMock.reset();
  ddbMock.reset();
  ddbMock.on(GetCommand).resolves({ Item: { status: "READY" } });

  const out = await handler(pdfEvent);

  assert.deepEqual(out.started, []);
  assert.deepEqual(out.skipped, ["BOX006/record.pdf"]);
  assert.equal(textractMock.commandCalls(StartDocumentTextDetectionCommand).length, 0);
  assert.equal(ddbMock.commandCalls(PutCommand).length, 0);
});
