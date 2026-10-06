"use strict";

export function safeDocsKey(raw, { requirePdf = false } = {}) {
  const key = String(raw ?? "").trim();
  if (!key) {
    const err = new Error("key is required");
    err.statusCode = 400;
    throw err;
  }
  if (key.length > 512) {
    const err = new Error("key is too long");
    err.statusCode = 400;
    throw err;
  }
  if (
    key.startsWith("/") ||
    key.includes("..") ||
    key.includes("\\") ||
    key.includes("//") ||
    /[\x00-\x1f]/.test(key)
  ) {
    const err = new Error("invalid key");
    err.statusCode = 400;
    throw err;
  }
  if (key.startsWith("ocr/") || key.startsWith("textract-output/") || key.includes("/.")) {
    const err = new Error("invalid key");
    err.statusCode = 400;
    throw err;
  }
  const parts = key.split("/");
  if (parts.length < 2 || parts.some((p) => !p || !/^[A-Za-z0-9._,'() &+-]+$/.test(p))) {
    const err = new Error("invalid key");
    err.statusCode = 400;
    throw err;
  }
  if (requirePdf && !key.toLowerCase().endsWith(".pdf")) {
    const err = new Error("key must be a PDF");
    err.statusCode = 400;
    throw err;
  }
  return key;
}

export function extractObjectKey(sourceKey, page) {
  const safe = safeDocsKey(sourceKey, { requirePdf: true });
  const folder = safe.split("/")[0];
  const filename = safe.split("/").pop() || "page.pdf";
  const stem = filename.replace(/\.pdf$/i, "") || "page";
  const n = Math.floor(Number(page));
  if (!Number.isFinite(n) || n < 1 || n > 9999) {
    const err = new Error("page must be a number from 1 to 9999");
    err.statusCode = 400;
    throw err;
  }
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${folder}/${stem}-p${n}-${stamp}.jpg`;
}

export function safeExtractKey(raw) {
  const key = safeDocsKey(raw);
  if (!/\.(jpe?g|png|webp)$/i.test(key)) {
    const err = new Error("key must be an extract image");
    err.statusCode = 400;
    throw err;
  }
  return key;
}

export function isImageContentType(value) {
  return /^image\/(jpeg|jpg|png|webp)$/i.test(value || "");
}

export function quotedEtag(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return raw.startsWith('"') ? raw : `"${raw.replaceAll('"', "")}"`;
}

export function partNumbersFromBody(body) {
  const numbers = Array.isArray(body?.partNumbers)
    ? body.partNumbers
    : [body?.partNumber];
  return [...new Set(numbers.map((n) => Math.floor(Number(n))))]
    .filter((n) => Number.isFinite(n) && n >= 1 && n <= 10000);
}

export function completeParts(incoming) {
  return (Array.isArray(incoming) ? incoming : [])
    .map((p) => ({
      PartNumber: Math.floor(Number(p.partNumber ?? p.PartNumber)),
      ETag: quotedEtag(p.etag ?? p.ETag),
    }))
    .filter((p) => p.PartNumber >= 1 && p.ETag)
    .sort((a, b) => a.PartNumber - b.PartNumber);
}
