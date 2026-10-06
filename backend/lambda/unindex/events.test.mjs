import { test } from "node:test";
import assert from "node:assert/strict";
import { isPdf, keysFromEvent, shouldIgnore } from "./events.mjs";

test("delete events decode the same key shapes as OCR start", () => {
  assert.deepEqual(keysFromEvent({ s3Key: "BOX+006/record.pdf" }), ["BOX 006/record.pdf"]);
  assert.deepEqual(keysFromEvent({ detail: { object: { key: "BOX006/gone.pdf" } } }), ["BOX006/gone.pdf"]);
  assert.deepEqual(keysFromEvent({
    Records: [{ s3: { object: { key: "BOX006/old.pdf" } } }],
  }), ["BOX006/old.pdf"]);
  assert.deepEqual(keysFromEvent({}), []);
});

test("non-PDFs and internal prefixes are left in the index", () => {
  assert.equal(isPdf("BOX006/record.pdf"), true);
  assert.equal(isPdf("BOX006/record.JPG"), false);
  assert.equal(shouldIgnore("ocr/job.json"), true);
  assert.equal(shouldIgnore("textract-output/page.pdf"), true);
  assert.equal(shouldIgnore("BOX006/.keep.pdf"), true);
  assert.equal(shouldIgnore("BOX006/record.pdf"), false);
});
