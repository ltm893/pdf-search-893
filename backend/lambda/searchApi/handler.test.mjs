import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { snippet } from "./query.mjs";

process.env.AWS_REGION = "us-east-1";
process.env.AWS_ACCESS_KEY_ID = "AKIATEST";
process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
delete process.env.AWS_PROFILE;
delete process.env.AWS_SESSION_TOKEN;
process.env.AWS_EC2_METADATA_DISABLED = "true";
process.env.DOCS_BUCKET = "docs-bucket";
process.env.INDEX_TABLE = "IndexTable";

const ddbMock = mockClient(DynamoDBDocumentClient);
mockClient(S3Client);

let handler;
before(async () => {
  ({ handler } = await import("./handler.mjs"));
});

test("suggest returns corpus terms that match the prefix", async () => {
  ddbMock.reset();
  ddbMock.on(GetCommand).resolves({
    Item: {
      terms: [
        { term: "chester", display: "Chester", count: 9 },
        { term: "john", display: "John", count: 4 },
      ],
    },
  });

  const res = await handler({
    httpMethod: "GET",
    resource: "/suggest",
    queryStringParameters: { q: "che" },
  });
  const body = JSON.parse(res.body);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(body.suggestions, [
    { term: "chester", display: "Chester", count: 9 },
  ]);
  const input = ddbMock.commandCalls(GetCommand)[0].args[0].input;
  assert.equal(input.TableName, "IndexTable");
  assert.deepEqual(input.Key, { pk: "VOCAB", sk: "CORPUS" });
});

test("documents returns a presigned download URL for the PDF", async () => {
  const res = await handler({
    httpMethod: "GET",
    resource: "/documents",
    queryStringParameters: { key: "BOX006/record.pdf" },
  });
  const body = JSON.parse(res.body);

  assert.equal(res.statusCode, 200);
  assert.equal(body.key, "BOX006/record.pdf");
  assert.equal(body.filename, "record.pdf");
  const url = new URL(body.url);
  assert.equal(url.hostname, "docs-bucket.s3.us-east-1.amazonaws.com");
  assert.equal(decodeURIComponent(url.pathname), "/BOX006/record.pdf");
  assert.equal(url.searchParams.get("X-Amz-Expires"), "3600");
  assert.ok(url.searchParams.get("X-Amz-Signature"));
});

test("GET /search lists indexed documents across scan pages", async () => {
  ddbMock.reset();
  ddbMock.on(ScanCommand).callsFake((input) => {
    if (!input.ExclusiveStartKey) {
      return {
        Items: [{
          s3Key: "BOX010/zeta.pdf",
          folder: "BOX010",
          filename: "zeta.pdf",
          status: "READY",
          pageCount: 4,
          description: "Zeta family record",
          topWords: [{ term: "zeta", count: 3 }],
        }],
        LastEvaluatedKey: { pk: "DOC#BOX010/zeta.pdf", sk: "META" },
      };
    }
    return {
      Items: [
        {
          s3Key: "BOX002/alpha.pdf",
          filename: "alpha.pdf",
          status: "OCR_STARTED",
        },
        {
          s3Key: "BOX016/not-a-pdf.pdf",
          folder: "BOX016",
          filename: "not-a-pdf.pdf",
          status: "OCR_FAILED",
        },
      ],
    };
  });

  const res = await handler({ httpMethod: "GET", resource: "/search" });
  const body = JSON.parse(res.body);

  assert.equal(res.statusCode, 200);
  assert.equal(body.query, "");
  assert.deepEqual(body.documents, [
    {
      key: "BOX002/alpha.pdf",
      folder: "BOX002",
      filename: "alpha.pdf",
      status: "OCR_STARTED",
      pageCount: 0,
      description: "",
      topWords: [],
    },
    {
      key: "BOX010/zeta.pdf",
      folder: "BOX010",
      filename: "zeta.pdf",
      status: "READY",
      pageCount: 4,
      description: "Zeta family record",
      topWords: [{ term: "zeta", count: 3 }],
    },
  ]);
  const scans = ddbMock.commandCalls(ScanCommand);
  assert.equal(scans.length, 2);
  assert.equal(scans[0].args[0].input.TableName, "IndexTable");
  assert.equal(scans[0].args[0].input.FilterExpression, "sk = :meta AND begins_with(pk, :doc)");
  assert.deepEqual(scans[0].args[0].input.ExpressionAttributeValues, { ":meta": "META", ":doc": "DOC#" });
  assert.deepEqual(scans[1].args[0].input.ExclusiveStartKey, { pk: "DOC#BOX010/zeta.pdf", sk: "META" });
});

test("GET /search?q= returns up to three snippets and skips other boxes", async () => {
  const mid = `${"x".repeat(120)}Wenner${"x".repeat(120)}`;
  ddbMock.reset();
  ddbMock.on(ScanCommand).resolves({
    Items: [
      { s3Key: "BOX002/0002_WENNER.pdf", folder: "BOX002", filename: "0002_WENNER.pdf", page: 1, text: mid },
      { s3Key: "BOX004/other.pdf", folder: "BOX004", filename: "other.pdf", page: 1, text: "Wenner in another box" },
      { s3Key: "BOX002/0002_WENNER.pdf", folder: "BOX002", filename: "0002_WENNER.pdf", page: 2, text: "Wenner page two" },
      { s3Key: "BOX002/0002_WENNER.pdf", folder: "BOX002", filename: "0002_WENNER.pdf", page: 3, text: "Wenner page three" },
      { s3Key: "BOX002/0002_WENNER.pdf", folder: "BOX002", filename: "0002_WENNER.pdf", page: 4, text: "Wenner page four" },
    ],
  });

  const res = await handler({
    httpMethod: "GET",
    resource: "/search",
    queryStringParameters: { q: "Wenner", boxes: "BOX002" },
  });
  const body = JSON.parse(res.body);

  assert.equal(res.statusCode, 200);
  assert.equal(body.query, "Wenner");
  assert.deepEqual(body.boxes, ["BOX002"]);
  assert.equal(body.hits.length, 1);
  assert.equal(body.hits[0].key, "BOX002/0002_WENNER.pdf");
  assert.equal(body.hits[0].folder, "BOX002");
  assert.equal(body.hits[0].filename, "0002_WENNER.pdf");
  assert.deepEqual(body.hits[0].matches, [
    { page: 1, snippet: snippet(mid, "wenner") },
    { page: 2, snippet: "Wenner page two" },
    { page: 3, snippet: "Wenner page three" },
  ]);
  const scan = ddbMock.commandCalls(ScanCommand)[0].args[0].input;
  assert.equal(scan.FilterExpression, "begins_with(sk, :page) AND contains(textLower, :q)");
  assert.deepEqual(scan.ExpressionAttributeValues, { ":page": "PAGE#", ":q": "wenner" });
});
