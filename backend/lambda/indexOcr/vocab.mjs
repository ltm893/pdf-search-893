"use strict";

/** Reusable term stats — not Ancestry-specific. Dropbox can import later. */

export const VOCAB_PK = "VOCAB";
export const CORPUS_SK = "CORPUS";
export const EMPTY_OCR_DESCRIPTION = "Scanned images; little readable text.";
export const MIN_TEXT_CHARS = 40;
export const TOP_WORDS_N = 20;
export const MAX_CORPUS_TERMS = 5000;
export const MIN_CORPUS_COUNT = 2;

const STOPWORDS = new Set(`
  the and for that with this from are was were been being have has had having
  not but you your they them their there then than into over after before
  about would could should will just also only very more most some any all
  each other into onto upon such both same than too can may might must
  a an of to in on at by as is it or be we he she his her its our out up
  if so no yes do did does doing done who what when where which while
  these those here how why own off per via etc unknown untitled page pages
  document documents scan scanned image images photo photos copy
  com www http https html
`.trim().split(/\s+/));

const TOKEN_RE = /[A-Za-z][A-Za-z']{2,}|\b(?:1[6-9]\d{2}|20\d{2})\b/g;

export function normalizeToken(raw) {
  let t = String(raw || "").toLowerCase();
  t = t.replace(/'+/g, "'").replace(/^'+|'+$/g, "");
  t = t.replace(/'s$/, "");
  return t;
}

export function isUsefulToken(token) {
  if (!token || token.length < 3) return false;
  if (STOPWORDS.has(token)) return false;
  if (/^[^a-z0-9]+$/.test(token)) return false;
  return true;
}

/** @returns {Map<string, { count: number, display: string }>} */
export function countTerms(text) {
  const counts = new Map();
  const src = String(text || "");
  const matches = src.match(TOKEN_RE) || [];
  for (const raw of matches) {
    const token = normalizeToken(raw);
    if (!isUsefulToken(token)) continue;
    const prev = counts.get(token);
    if (prev) prev.count += 1;
    else counts.set(token, { count: 1, display: raw.replace(/'s$/i, "") });
  }
  return counts;
}

export function topWordsFromCounts(counts, n = TOP_WORDS_N) {
  return [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([term, info]) => ({ term, count: info.count, display: info.display || term }));
}

export function mergeCounts(into, from) {
  for (const [term, info] of from.entries()) {
    const prev = into.get(term);
    if (prev) {
      prev.count += info.count;
      if (info.display && info.display.length > (prev.display || "").length) {
        prev.display = info.display;
      }
    } else {
      into.set(term, { count: info.count, display: info.display });
    }
  }
  return into;
}

export function corpusTermsFromCounts(counts) {
  return [...counts.entries()]
    .filter(([, info]) => info.count >= MIN_CORPUS_COUNT)
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, MAX_CORPUS_TERMS)
    .map(([term, info]) => ({ term, count: info.count, display: info.display || term }));
}

export function mergeCorpusTerms(existing, incomingCounts) {
  const map = new Map();
  for (const row of existing || []) {
    if (!row?.term) continue;
    map.set(row.term, { count: Number(row.count) || 0, display: row.display || row.term });
  }
  mergeCounts(map, incomingCounts);
  return corpusTermsFromCounts(map);
}
