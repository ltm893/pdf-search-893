import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mockClient } from "aws-sdk-client-mock";
import { TextractClient, GetDocumentTextDetectionCommand } from "@aws-sdk/client-textract";
import { DynamoDBDocumentClient, BatchWriteCommand, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, DeleteObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";

process.env.AWS_REGION = "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
delete process.env.AWS_PROFILE;
delete process.env.AWS_SESSION_TOKEN;
process.env.AWS_EC2_METADATA_DISABLED = "true";
process.env.DOCS_BUCKET = "docs-bucket";
process.env.INDEX_TABLE = "IndexTable";

const textractMock = mockClient(TextractClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);
const bedrockMock = mockClient(BedrockRuntimeClient);

let handler;
before(async () => {
  ({ handler } = await import("./handler.mjs"));
});

const pageText = "Church Church baptism of John Smith at Chester Church in the year 1892 and again.";

test("a succeeded Textract job stores the page, description, and vocab", async () => {
  textractMock.reset();
  ddbMock.reset();
  s3Mock.reset();
  bedrockMock.reset();
  s3Mock.on(HeadObjectCommand).resolves({});
  textractMock.on(GetDocumentTextDetectionCommand).resolves({
    DocumentMetadata: { Pages: 1 },
    Blocks: [
      { BlockType: "LINE", Page: 1, Text: pageText },
      { BlockType: "WORD", Page: 1, Text: "ignored" },
    ],
  });
  bedrockMock.on(ConverseCommand).resolves({
    output: { message: { content: [{ text: "Baptism record for John Smith at Chester, 1892." }] } },
  });
  ddbMock.on(BatchWriteCommand).resolves({});
  ddbMock.on(GetCommand).resolves({ Item: { terms: [] } });
  ddbMock.on(PutCommand).resolves({});

  const out = await handler({
    JobId: "job-123",
    Status: "SUCCEEDED",
    DocumentLocation: { S3ObjectName: "BOX006/record.pdf" },
  });

  assert.deepEqual(out, { indexed: 1 });
  assert.equal(textractMock.commandCalls(GetDocumentTextDetectionCommand)[0].args[0].input.JobId, "job-123");

  const page = ddbMock.commandCalls(BatchWriteCommand)[0].args[0].input
    .RequestItems.IndexTable[0].PutRequest.Item;
  assert.equal(page.pk, "DOC#BOX006/record.pdf");
  assert.equal(page.sk, "PAGE#00001");
  assert.equal(page.text, pageText);
  assert.match(page.textLower, /chester/);

  const puts = ddbMock.commandCalls(PutCommand).map((call) => call.args[0].input.Item);
  const vocab = puts.find((item) => item.pk === "VOCAB");
  const meta = puts.find((item) => item.pk === "DOC#BOX006/record.pdf");
  assert.equal(vocab.sk, "CORPUS");
  assert.equal(vocab.terms.find((term) => term.term === "church").count, 3);
  assert.equal(meta.status, "READY");
  assert.equal(meta.pageCount, 1);
  assert.equal(meta.description, "Baptism record for John Smith at Chester, 1892.");
  assert.equal(meta.topWords[0].term, "church");
});

test("a failed Textract job deletes the PDF and leaves no index row", async () => {
  textractMock.reset();
  ddbMock.reset();
  s3Mock.reset();
  s3Mock.on(DeleteObjectCommand).resolves({});
  ddbMock.on(QueryCommand).resolves({
    Items: [{ pk: "DOC#BOX006/bad.pdf", sk: "META", jobId: "job-fail" }],
  });
  ddbMock.on(BatchWriteCommand).resolves({});

  const out = await handler({
    JobId: "job-fail",
    Status: "FAILED",
    StatusMessage: "bad pdf",
    DocumentLocation: { S3ObjectName: "BOX006/bad.pdf" },
  });

  assert.deepEqual(out, { indexed: 1 });
  assert.equal(textractMock.commandCalls(GetDocumentTextDetectionCommand).length, 0);
  assert.equal(ddbMock.commandCalls(PutCommand).length, 0);
  const deleted = s3Mock.commandCalls(DeleteObjectCommand)[0].args[0].input;
  assert.equal(deleted.Bucket, "docs-bucket");
  assert.equal(deleted.Key, "BOX006/bad.pdf");
  const keys = ddbMock.commandCalls(BatchWriteCommand)[0].args[0].input
    .RequestItems.IndexTable.map((row) => row.DeleteRequest.Key);
  assert.deepEqual(keys, [
    { pk: "DOC#BOX006/bad.pdf", sk: "META" },
    { pk: "JOB#job-fail", sk: "META" },
  ]);
});

test("indexing skips a PDF that is already gone", async () => {
  textractMock.reset();
  ddbMock.reset();
  s3Mock.reset();
  const missing = new Error("missing");
  missing.name = "NotFound";
  missing.$metadata = { httpStatusCode: 404 };
  s3Mock.on(HeadObjectCommand).rejects(missing);

  await handler({
    JobId: "job-gone",
    Status: "SUCCEEDED",
    DocumentLocation: { S3ObjectName: "BOX006/gone.pdf" },
  });

  assert.equal(textractMock.commandCalls(GetDocumentTextDetectionCommand).length, 0);
  assert.equal(ddbMock.commandCalls(BatchWriteCommand).length, 0);
  assert.equal(ddbMock.commandCalls(PutCommand).length, 0);
});
