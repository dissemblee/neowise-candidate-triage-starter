import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { classify } from "./mock-ai.mjs";
import { setTimeout as delay } from "node:timers/promises";

const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);
const MODEL_TIMEOUT_MS = 300;
const html = await readFile(new URL("./index.html", import.meta.url));

function manualReview(response) {
  return json(response, 200, {
    status: "manual_review",
    topic: null,
    draft: null,
  });
}

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function handleTriage(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);

  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return json(response, 400, { status: "invalid_input" });
  }

  if (
    parsed === null ||
    typeof parsed !== "object" ||
    typeof parsed.text !== "string" ||
    parsed.text.trim() === ""
  ) {
    return json(response, 400, { status: "invalid_input" });
  }

  let raw;
  try {
    raw = await classify(parsed.text, { signal: AbortSignal.timeout(MODEL_TIMEOUT_MS) });
  } catch {
    return manualReview(response);
  }

  let model;
  try {
    model = JSON.parse(raw);
  } catch {
    return manualReview(response);
  }

  const { topic, draft } = model ?? {};

  const topicOk = typeof topic === "string" && ALLOWED_TOPICS.has(topic);
  const draftOk = typeof draft === "string" && draft.trim() !== "";

  if (!topicOk || !draftOk) {
    return manualReview(response);
  }

  return json(response, 200, { status: "ready", topic, draft });
}

createServer(async (request, response) => {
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
  } catch {
    json(response, 500, { status: "server_error" });
  }
}).listen(Number(process.env.PORT || 3000), "127.0.0.1");
