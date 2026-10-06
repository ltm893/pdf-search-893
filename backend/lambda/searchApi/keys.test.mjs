import { test } from "node:test";
import assert from "node:assert/strict";
import { safeDocsKey } from "./keys.mjs";

function reject(raw, message, opts) {
  assert.throws(() => safeDocsKey(raw, opts), (err) => {
    assert.equal(err.message, message);
    assert.equal(err.statusCode, 400);
    return true;
  });
}

test("accepts a folder and a PDF name", () => {
  assert.equal(safeDocsKey("  BOX006/0013 John's (copy).pdf  "), "BOX006/0013 John's (copy).pdf");
  assert.equal(safeDocsKey("BOX006/notes.txt"), "BOX006/notes.txt");
});

test("requirePdf accepts only a PDF extension", () => {
  assert.equal(safeDocsKey("BOX006/record.PDF", { requirePdf: true }), "BOX006/record.PDF");
  reject("BOX006/record.jpg", "key must be a PDF", { requirePdf: true });
});

test("rejects empty, oversized, and unsafe keys", () => {
  reject("", "key is required");
  reject("   ", "key is required");
  reject(`${"a".repeat(256)}/${"b".repeat(256)}`, "key is too long");
  reject("/BOX006/record.pdf", "invalid key");
  reject("BOX006/../secret.pdf", "invalid key");
  reject("BOX006\\record.pdf", "invalid key");
  reject("BOX006//record.pdf", "invalid key");
  reject("BOX006/rec\nord.pdf", "invalid key");
  reject("ocr/record.pdf", "invalid key");
  reject("textract-output/record.pdf", "invalid key");
  reject("BOX006/.hidden.pdf", "invalid key");
  reject("record.pdf", "invalid key");
  reject("BOX006/rec$ord.pdf", "invalid key");
});
