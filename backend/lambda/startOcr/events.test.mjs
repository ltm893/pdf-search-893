import { test } from "node:test";
import assert from "node:assert/strict";
import {
  docPk,
  filenameFromKey,
  folderFromKey,
  isPdf,
  jobTagFromKey,
  keysFromEvent,
  shouldIgnore,
} from "./events.mjs";

test("object keys are read from direct, batch, EventBridge, and S3 records", () => {
  assert.deepEqual(keysFromEvent({ s3Key: "BOX%20006/a+b.pdf" }), ["BOX 006/a b.pdf"]);
  assert.deepEqual(keysFromEvent({ s3Keys: ["BOX006/a.pdf", "BOX006/b.PDF"] }), [
    "BOX006/a.pdf",
    "BOX006/b.PDF",
  ]);
  assert.deepEqual(keysFromEvent({ detail: { object: { key: "BOX006/c.pdf" } } }), ["BOX006/c.pdf"]);
  assert.deepEqual(keysFromEvent({
    Records: [
      { s3: { object: { key: "BOX006/d.pdf" } } },
      { s3: { object: {} } },
    ],
  }), ["BOX006/d.pdf"]);
  assert.deepEqual(keysFromEvent({}), []);
});

test("only real PDFs outside OCR prefixes are indexed", () => {
  assert.equal(isPdf("BOX006/record.PDF"), true);
  assert.equal(isPdf("BOX006/record.jpg"), false);
  assert.equal(shouldIgnore("ocr/record.pdf"), true);
  assert.equal(shouldIgnore("textract-output/record.pdf"), true);
  assert.equal(shouldIgnore("BOX006/.hidden.pdf"), true);
  assert.equal(shouldIgnore("BOX006/record.pdf"), false);
});

test("job tags stay inside Textract's 64-character set", () => {
  assert.equal(jobTagFromKey("BOX 006/John's.pdf"), "BOX_006_John_s.pdf");
  assert.equal(jobTagFromKey("___"), "doc");
  assert.equal(jobTagFromKey("a".repeat(80)).length, 64);
  assert.equal(jobTagFromKey("a".repeat(80)), "a".repeat(64));
  assert.equal(docPk("BOX006/record.pdf"), "DOC#BOX006/record.pdf");
  assert.equal(folderFromKey("BOX006/record.pdf"), "BOX006");
  assert.equal(folderFromKey(""), "ROOT");
  assert.equal(filenameFromKey("BOX006/record.pdf"), "record.pdf");
});
