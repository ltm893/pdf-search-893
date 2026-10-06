"use strict";

export function keysFromEvent(event) {
  if (event?.s3Key) return [decodeKey(event.s3Key)];
  if (Array.isArray(event?.s3Keys)) {
    return event.s3Keys.map((k) => decodeKey(k));
  }
  if (event?.detail?.object?.key) {
    return [decodeKey(event.detail.object.key)];
  }
  if (Array.isArray(event?.Records)) {
    return event.Records
      .map((r) => r?.s3?.object?.key)
      .filter(Boolean)
      .map((k) => decodeKey(k));
  }
  return [];
}

export function decodeKey(raw) {
  return decodeURIComponent(String(raw).replace(/\+/g, " "));
}

export function isPdf(key) {
  return String(key).toLowerCase().endsWith(".pdf");
}

export function shouldIgnore(key) {
  return key.startsWith("ocr/") || key.startsWith("textract-output/") || key.includes("/.");
}

export function docPk(key) {
  return `DOC#${key}`;
}

export function folderFromKey(key) {
  const part = (String(key).split("/")[0] || "").trim();
  return part || "ROOT";
}

export function filenameFromKey(key) {
  return String(key).split("/").pop() || key;
}

// Textract JobTag: 1-64 chars matching [a-zA-Z0-9_.\-:]+  (no spaces or slashes)
export function jobTagFromKey(key) {
  const sanitized = String(key).replace(/[^a-zA-Z0-9_.\-:]/g, "_").replace(/_+/g, "_");
  const trimmed = sanitized.replace(/^_+|_+$/g, "") || "doc";
  return trimmed.length <= 64 ? trimmed : trimmed.slice(-64);
}
