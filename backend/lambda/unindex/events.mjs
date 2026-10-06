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
