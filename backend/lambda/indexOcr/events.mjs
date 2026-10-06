"use strict";

export function messagesFromEvent(event) {
  if (event?.JobId) return [event];
  const records = event?.Records ?? [];
  return records.map((r) => {
    const raw = r?.Sns?.Message ?? r?.body ?? "";
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  });
}

export function folderFromKey(key) {
  const part = (String(key).split("/")[0] || "").trim();
  return part || "ROOT";
}

export function filenameFromKey(key) {
  return String(key).split("/").pop() || key;
}
