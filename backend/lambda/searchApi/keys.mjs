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
