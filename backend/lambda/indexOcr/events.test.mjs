import { test } from "node:test";
import assert from "node:assert/strict";
import { filenameFromKey, folderFromKey, messagesFromEvent } from "./events.mjs";

test("a direct Textract event is the message", () => {
  const event = { JobId: "job-1", Status: "SUCCEEDED" };
  assert.deepEqual(messagesFromEvent(event), [event]);
});

test("SNS and body records are parsed, and bad JSON is skipped", () => {
  const parsed = messagesFromEvent({
    Records: [
      { Sns: { Message: JSON.stringify({ JobId: "job-2", Status: "FAILED" }) } },
      { body: JSON.stringify({ JobId: "job-3" }) },
      { Sns: { Message: "not-json" } },
    ],
  });
  assert.deepEqual(parsed, [
    { JobId: "job-2", Status: "FAILED" },
    { JobId: "job-3" },
    {},
  ]);
  assert.deepEqual(messagesFromEvent({}), []);
});

test("folder and filename come from the object key", () => {
  assert.equal(folderFromKey("BOX006/nested/record.pdf"), "BOX006");
  assert.equal(folderFromKey("record.pdf"), "record.pdf");
  assert.equal(folderFromKey(""), "ROOT");
  assert.equal(filenameFromKey("BOX006/nested/record.pdf"), "record.pdf");
});
