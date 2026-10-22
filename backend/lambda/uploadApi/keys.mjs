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

export function extractBatchTime(raw, now = new Date()) {
  const text = String(raw ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(text)) return now;
  const when = new Date(text);
  if (!Number.isFinite(when.getTime())) return now;
  if (Math.abs(now.getTime() - when.getTime()) > 24 * 60 * 60 * 1000) return now;
  return when;
}

export function extractObjectKey(sourceKey, page, now = new Date()) {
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
  const when = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const stamp = when.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${folder}/${stem}-p${n}-${stamp}.jpg`;
}

export const EXTRACT_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Seconds left before a 7-day extract should be deleted. Null when the upload time is unknown. */
export function extractSecondsRemaining(lastModified, now = new Date()) {
  const created = lastModified instanceof Date ? lastModified.getTime() : Date.parse(String(lastModified ?? ""));
  if (!Number.isFinite(created)) return null;
  const elapsed = Math.floor((now.getTime() - created) / 1000);
  return Math.max(0, EXTRACT_TTL_SECONDS - Math.max(0, elapsed));
}

export function parseExtractKey(raw) {
  let key;
  try {
    key = safeExtractKey(raw);
  } catch {
    return null;
  }
  const slash = key.indexOf("/");
  const folder = key.slice(0, slash);
  const name = key.slice(slash + 1);
  const match = /^(.*)-p(\d+)-(\d{8}T\d{6}Z)\.(jpe?g|png|webp)$/i.exec(name);
  if (!match || !match[1]) return null;
  const stamp = match[3].toUpperCase();
  const createdAt = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
  return {
    key,
    folder,
    filename: `${match[1]}.pdf`,
    page: Number(match[2]),
    stamp: stamp.toUpperCase(),
    createdAt,
  };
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
