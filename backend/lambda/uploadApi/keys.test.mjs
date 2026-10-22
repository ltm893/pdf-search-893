import { test } from "node:test";
import assert from "node:assert/strict";
import {
  completeParts,
  EXTRACT_TTL_SECONDS,
  extractBatchTime,
  extractObjectKey,
  extractSecondsRemaining,
  parseExtractKey,
  isImageContentType,
  partNumbersFromBody,
  quotedEtag,
  safeDocsKey,
  safeExtractKey,
} from "./keys.mjs";

function reject(fn, message) {
  assert.throws(fn, (err) => {
    assert.equal(err.message, message);
    assert.equal(err.statusCode, 400);
    return true;
  });
}

test("upload keys must be a PDF under a folder", () => {
  assert.equal(safeDocsKey("BOX006/record.pdf", { requirePdf: true }), "BOX006/record.pdf");
  reject(() => safeDocsKey("BOX006/record.jpg", { requirePdf: true }), "key must be a PDF");
  reject(() => safeDocsKey("BOX006/../secret.pdf", { requirePdf: true }), "invalid key");
});

test("extract images land beside the source PDF with a page number", () => {
  const key = extractObjectKey("BOX006/nested/record.pdf", 3);
  assert.match(key, /^BOX006\/record-p3-\d{8}T\d{6}Z\.jpg$/);
  reject(() => extractObjectKey("BOX006/record.pdf", 0), "page must be a number from 1 to 9999");
  reject(() => extractObjectKey("BOX006/record.pdf", 10000), "page must be a number from 1 to 9999");
  reject(() => extractObjectKey("BOX006/record.txt", 1), "key must be a PDF");
});

test("pages saved together share one timestamp", () => {
  const when = new Date("2026-10-22T12:00:00.000Z");
  assert.equal(extractObjectKey("BOX005/0003.pdf", 4, when), "BOX005/0003-p4-20261022T120000Z.jpg");
  assert.equal(extractObjectKey("BOX005/0003.pdf", 10, when), "BOX005/0003-p10-20261022T120000Z.jpg");
  assert.equal(extractBatchTime("2026-10-22T12:00:00.000Z", when).toISOString(), when.toISOString());
  assert.equal(extractBatchTime("not-a-time", when).toISOString(), when.toISOString());
  assert.equal(extractBatchTime("2020-01-01T00:00:00.000Z", when).toISOString(), when.toISOString());
});

test("extract keys are images and content types stay in the image set", () => {
  assert.equal(safeExtractKey("BOX006/record-p1.jpg"), "BOX006/record-p1.jpg");
  assert.equal(safeExtractKey("BOX006/record-p1.JPEG"), "BOX006/record-p1.JPEG");
  assert.equal(safeExtractKey("BOX006/record-p1.png"), "BOX006/record-p1.png");
  assert.equal(safeExtractKey("BOX006/record-p1.webp"), "BOX006/record-p1.webp");
  reject(() => safeExtractKey("BOX006/record.pdf"), "key must be an extract image");
  assert.equal(isImageContentType("image/jpeg"), true);
  assert.equal(isImageContentType("image/JPG"), true);
  assert.equal(isImageContentType("application/pdf"), false);
  assert.equal(isImageContentType(""), false);
});

test("an extract key names the box, PDF, page, and time", () => {
  assert.deepEqual(parseExtractKey("BOX002/0002_record-p10-20261007T191250Z.jpg"), {
    key: "BOX002/0002_record-p10-20261007T191250Z.jpg",
    folder: "BOX002",
    filename: "0002_record.pdf",
    page: 10,
    stamp: "20261007T191250Z",
    createdAt: "2026-10-07T19:12:50Z",
  });
  assert.equal(parseExtractKey("BOX002/notes.txt"), null);
});

test("an extract lasts 7 days from upload", () => {
  const now = new Date("2026-10-07T15:00:00Z");
  assert.equal(extractSecondsRemaining(now, now), EXTRACT_TTL_SECONDS);
  assert.equal(extractSecondsRemaining(new Date("2026-10-01T15:00:00Z"), now), 24 * 60 * 60);
  assert.equal(extractSecondsRemaining(new Date("2026-09-30T15:00:00Z"), now), 0);
  assert.equal(extractSecondsRemaining(null, now), null);
});

test("multipart parts are quoted, deduped, and ordered", () => {
  assert.equal(quotedEtag("abc"), '"abc"');
  assert.equal(quotedEtag('"abc"'), '"abc"');
  assert.equal(quotedEtag(' a"b '), '"ab"');
  assert.equal(quotedEtag(""), "");

  assert.deepEqual(partNumbersFromBody({ partNumbers: [2, 2, 0, 10001, "3"] }), [2, 3]);
  assert.deepEqual(partNumbersFromBody({ partNumber: 1 }), [1]);
  assert.deepEqual(partNumbersFromBody({ partNumbers: [] }), []);

  assert.deepEqual(completeParts([
    { partNumber: 2, etag: "bbb" },
    { PartNumber: 1, ETag: '"aaa"' },
    { partNumber: 0, etag: "nope" },
    { partNumber: 3 },
  ]), [
    { PartNumber: 1, ETag: '"aaa"' },
    { PartNumber: 2, ETag: '"bbb"' },
  ]);
});
