import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classify as defaultClassify } from "./mock-ai.mjs";

export const TOPICS = new Set(["delivery", "pricing", "other"]);
export const MODEL_TIMEOUT_MS = 300;
const MAX_BODY_BYTES = 64 * 1024;

const INVALID_INPUT = { status: "invalid_input" };
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

const html = await readFile(new URL("./index.html", import.meta.url));

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Returns the trimmed request text, or null when the input is not acceptable.
export function parseInput(raw) {
  if (raw == null) return null;
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.text !== "string") return null;
  const text = body.text.trim();
  return text ? text : null;
}

// The AI result is checked here, regardless of what the model claims:
// valid JSON, a known topic and a non-blank draft. Anything else is null.
export function parseModelOutput(output) {
  if (typeof output !== "string") return null;
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    return null;
  }
  if (result === null || typeof result !== "object") return null;
  const { topic, draft } = result;
  if (typeof topic !== "string" || !TOPICS.has(topic)) return null;
  if (typeof draft !== "string" || !draft.trim()) return null;
  return { topic, draft: draft.trim() };
}

async function callModel(classify, text, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Model timeout"));
    }, timeoutMs);
  });
  try {
    // The race also covers a model that ignores the abort signal.
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createApp({ classify = defaultClassify, timeoutMs = MODEL_TIMEOUT_MS, log = console } = {}) {
  async function handleTriage(request, response) {
    const text = parseInput(await readBody(request));
    if (text === null) return json(response, 400, INVALID_INPUT);

    let output;
    try {
      output = await callModel(classify, text, timeoutMs);
    } catch (error) {
      log.warn(`triage: model failed: ${error.message}`);
      return json(response, 200, MANUAL_REVIEW);
    }

    const result = parseModelOutput(output);
    if (!result) {
      log.warn(`triage: unusable model output: ${String(output).slice(0, 200)}`);
      return json(response, 200, MANUAL_REVIEW);
    }
    return json(response, 200, { status: "ready", ...result });
  }

  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response);
    } catch (error) {
      log.error(error);
      if (!response.headersSent) json(response, 500, { status: "server_error" });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  createApp().listen(port, "127.0.0.1", () => {
    console.log(`http://127.0.0.1:${port}`);
  });
}
