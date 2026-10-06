import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";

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
