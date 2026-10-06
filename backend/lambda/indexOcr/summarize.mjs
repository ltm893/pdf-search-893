"use strict";

/** Reusable short-text summarizer — not Ancestry-specific. Dropbox can import later. */

import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { EMPTY_OCR_DESCRIPTION, MIN_TEXT_CHARS } from "./vocab.mjs";

const MODEL_ID = process.env.BEDROCK_MODEL_ID || "anthropic.claude-3-haiku-20240307-v1:0";
const FALLBACK_MODEL_ID = process.env.BEDROCK_FALLBACK_MODEL_ID || "amazon.nova-lite-v1:0";
const MAX_EXCERPT = 8000;
const MAX_DESCRIPTION = 600;

const PROMPT = "Write a 1-2 sentence description of this scanned document for a family archive. Mention names, places, dates, and churches when they appear. No preamble, labels, or quotation marks.";

let client;
let warnedFallback = false;

function bedrock() {
  if (!client) client = new BedrockRuntimeClient({});
  return client;
}

function isUseCaseBlocked(err) {
  const msg = String(err?.message || err || "");
  return /use case details/i.test(msg)
    || /you don't have access to the model/i.test(msg)
    || /marked by provider as Legacy/i.test(msg);
}

async function converse(modelId, excerpt) {
  const resp = await bedrock().send(new ConverseCommand({
    modelId,
    inferenceConfig: { maxTokens: 120, temperature: 0.2 },
    messages: [{
      role: "user",
      content: [{ text: `${PROMPT}\n\n${excerpt}` }],
    }],
  }));
  return (resp.output?.message?.content || [])
    .map((part) => (part && part.text) || "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["']|["']$/g, "");
}

export async function summarizeText(text) {
  const trimmed = String(text || "").replace(/\s+/g, " ").trim();
  if (trimmed.length < MIN_TEXT_CHARS) return EMPTY_OCR_DESCRIPTION;

  const excerpt = trimmed.slice(0, MAX_EXCERPT);
  let description = "";
  try {
    description = await converse(MODEL_ID, excerpt);
  } catch (err) {
    if (!isUseCaseBlocked(err) || MODEL_ID === FALLBACK_MODEL_ID) throw err;
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn(`Bedrock ${MODEL_ID} blocked (${err.message}); using ${FALLBACK_MODEL_ID}`);
    }
    description = await converse(FALLBACK_MODEL_ID, excerpt);
  }
  if (!description) return trimmed.slice(0, 180);
  return description.slice(0, MAX_DESCRIPTION);
}
