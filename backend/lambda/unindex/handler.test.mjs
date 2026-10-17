import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, QueryCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client, HeadObjectCommand } from "@aws-sdk/client-s3";

process.env.AWS_REGION = "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
delete process.env.AWS_PROFILE;
delete process.env.AWS_SESSION_TOKEN;
process.env.AWS_EC2_METADATA_DISABLED = "true";
process.env.DOCS_BUCKET = "docs-bucket";
process.env.INDEX_TABLE = "IndexTable";

const ddbMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);

let handler;
before(async () => {
  ({ handler } = await import("./handler.mjs"));
});

const KEY = "BOX006/record.pdf";

function notFound() {
  const err = new Error("missing");
  err.name = "NotFound";
  err.$metadata = { httpStatusCode: 404 };
  return err;
}

test("a delete skips files that are not indexed PDFs", async () => {
  ddbMock.reset();
  s3Mock.reset();

  const out = await handler({
    Records: [
      { s3: { object: { key: "BOX006/notes.txt" } } },
      { s3: { object: { key: "ocr/job.pdf" } } },
    ],
  });

  assert.deepEqual(out, {
    removed: [],
    skipped: ["BOX006/notes.txt", "ocr/job.pdf"],
  });
  assert.equal(s3Mock.commandCalls(HeadObjectCommand).length, 0);
  assert.equal(ddbMock.commandCalls(QueryCommand).length, 0);
  assert.equal(ddbMock.commandCalls(BatchWriteCommand).length, 0);
});

test("a PDF that is still in the bucket stays in the index", async () => {
  ddbMock.reset();
  s3Mock.reset();
  s3Mock.on(HeadObjectCommand).resolves({});

  const out = await handler({ detail: { object: { key: KEY } } });

  assert.deepEqual(out, { removed: [], skipped: [KEY] });
  const head = s3Mock.commandCalls(HeadObjectCommand)[0].args[0].input;
  assert.equal(head.Bucket, "docs-bucket");
  assert.equal(head.Key, KEY);
  assert.equal(ddbMock.commandCalls(QueryCommand).length, 0);
  assert.equal(ddbMock.commandCalls(BatchWriteCommand).length, 0);
});

test("a deleted PDF removes its document, page, and job rows", async () => {
  ddbMock.reset();
  s3Mock.reset();
  s3Mock.on(HeadObjectCommand).rejects(notFound());
  const pages = Array.from({ length: 25 }, (_, i) => ({
    pk: `DOC#${KEY}`,
    sk: `PAGE#${String(i + 1).padStart(5, "0")}`,
  }));
  ddbMock.on(QueryCommand).callsFake((input) => {
    if (!input.ExclusiveStartKey) {
      return {
        Items: [{ pk: `DOC#${KEY}`, sk: "META", jobId: "job-9" }, ...pages.slice(0, 24)],
        LastEvaluatedKey: { pk: `DOC#${KEY}`, sk: "PAGE#00024" },
      };
    }
    return { Items: [pages[24]] };
  });
  ddbMock.on(BatchWriteCommand).resolves({});

  const out = await handler({ s3Key: KEY });

  assert.deepEqual(out, { removed: [{ key: KEY, deleted: 27 }], skipped: [] });
  const queries = ddbMock.commandCalls(QueryCommand);
  assert.equal(queries.length, 2);
  assert.equal(queries[0].args[0].input.TableName, "IndexTable");
  assert.equal(queries[0].args[0].input.KeyConditionExpression, "pk = :pk");
  assert.deepEqual(queries[0].args[0].input.ExpressionAttributeValues, { ":pk": `DOC#${KEY}` });
  assert.deepEqual(queries[1].args[0].input.ExclusiveStartKey, { pk: `DOC#${KEY}`, sk: "PAGE#00024" });

  const batches = ddbMock.commandCalls(BatchWriteCommand);
  assert.equal(batches.length, 2);
  const keys = batches.flatMap((call) => call.args[0].input.RequestItems.IndexTable.map((row) => row.DeleteRequest.Key));
  assert.equal(keys.length, 27);
  assert.equal(batches[0].args[0].input.RequestItems.IndexTable.length, 25);
  assert.deepEqual(keys[0], { pk: `DOC#${KEY}`, sk: "META" });
  assert.deepEqual(keys[25], { pk: `DOC#${KEY}`, sk: "PAGE#00025" });
  assert.deepEqual(keys[26], { pk: "JOB#job-9", sk: "META" });
});

test("an unexpected bucket error is not treated as a delete", async () => {
  ddbMock.reset();
  s3Mock.reset();
  const err = new Error("throttled");
  err.name = "ThrottlingException";
  err.$metadata = { httpStatusCode: 500 };
  s3Mock.on(HeadObjectCommand).rejects(err);

  await assert.rejects(
    () => handler({ s3Key: KEY }),
    /throttled/,
  );
  assert.equal(ddbMock.commandCalls(BatchWriteCommand).length, 0);
});
