"use strict";

export function foldersFromQuery(event) {
  const multi = event?.multiValueQueryStringParameters?.boxes;
  const raw = Array.isArray(multi) && multi.length
    ? multi.join(",")
    : (event?.queryStringParameters?.boxes ?? "");
  const out = [];
  const seen = new Set();
  for (const part of String(raw).split(",")) {
    let name = part.trim();
    try {
      name = decodeURIComponent(name.replace(/\+/g, " ")).trim();
    } catch {
      name = name.trim();
    }
    if (!name || seen.has(name) || name.includes("..") || name.includes("/") || name.includes("\\")) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

export function snippet(text, needle, radius = 90) {
  const lower = text.toLowerCase();
  const i = lower.indexOf(needle);
  if (i < 0) return text.slice(0, 180);
  const start = Math.max(0, i - radius);
  const end = Math.min(text.length, i + needle.length + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export function rankSuggestions(terms, query, limit = 10) {
  const prefix = String(query || "").toLowerCase();
  return (terms || [])
    .filter((t) => {
      const term = String(t.term || "").toLowerCase();
      const display = String(t.display || "").toLowerCase();
      if (!prefix) return true;
      return term.startsWith(prefix) || display.startsWith(prefix);
    })
    .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0) || String(a.term).localeCompare(String(b.term)))
    .slice(0, limit)
    .map((t) => ({
      term: t.term,
      display: t.display || t.term,
      count: Number(t.count) || 0,
    }));
}
