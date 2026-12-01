import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { classify } from "./mock-ai.mjs";

const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);
const MODEL_TIMEOUT_MS = 300;

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

const manualReview = (res) =>
  json(res, 200, { status: "manual_review", topic: null, draft: null });

async function handleTriage(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);

  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return json(res, 400, { status: "invalid_input" });
  }
  if (
    parsed === null || typeof parsed !== "object" ||
    typeof parsed.text !== "string" || parsed.text.trim() === ""
  ) {
    return json(res, 400, { status: "invalid_input" });
  }

  let raw;
  try {
    raw = await classify(parsed.text, { signal: AbortSignal.timeout(MODEL_TIMEOUT_MS) });
  } catch {
    return manualReview(res);
  }

  let model;
  try {
    model = JSON.parse(raw);
  } catch {
    return manualReview(res);
  }

  const { topic, draft } = model ?? {};
  const topicOk = typeof topic === "string" && ALLOWED_TOPICS.has(topic);
  const draftOk = typeof draft === "string" && draft.trim() !== "";
  if (!topicOk || !draftOk) return manualReview(res);

  return json(res, 200, { status: "ready", topic, draft });
}

let server;
let baseUrl;

before(async () => {
  server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/api/triage") {
      return json(res, 404, { status: "not_found" });
    }
    try {
      await handleTriage(req, res);
    } catch {
      json(res, 500, { status: "server_error" });
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}/api/triage`;
});

after(() => new Promise((r) => server.close(r)));

async function post(body) {
  const res = await fetch(baseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { status: res.status, body: await res.json() };
}

test("manual_review при таймауте модели (лимит 300 мс)", async () => {
  const started = Date.now();
  const { status, body } = await post('{"text":"[timeout] доставка"}');
  const elapsed = Date.now() - started;

  assert.equal(status, 200);
  assert.deepEqual(body, { status: "manual_review", topic: null, draft: null });
  assert.ok(elapsed < 1000, `ответ должен прийти раньше 1.2 с мока, было ${elapsed} мс`);
  assert.ok(elapsed >= 250, `таймаут должен сработать около 300 мс, было ${elapsed} мс`);
});

test("manual_review при ошибке модели ([error])", async () => {
  const { status, body } = await post('{"text":"[error] тест"}');
  assert.equal(status, 200);
  assert.deepEqual(body, { status: "manual_review", topic: null, draft: null });
});

test("manual_review при не-JSON ответе модели ([bad-json])", async () => {
  const { status, body } = await post('{"text":"[bad-json] тест"}');
  assert.equal(status, 200);
  assert.deepEqual(body, { status: "manual_review", topic: null, draft: null });
});

test("manual_review при недопустимой теме ([bad-topic] -> refund)", async () => {
  const { status, body } = await post('{"text":"[bad-topic] вернуть"}');
  assert.equal(status, 200);
  assert.deepEqual(body, { status: "manual_review", topic: null, draft: null });
});

test("manual_review при пустом черновике ([empty-draft])", async () => {
  const { status, body } = await post('{"text":"[empty-draft] доставка"}');
  assert.equal(status, 200);
  assert.deepEqual(body, { status: "manual_review", topic: null, draft: null });
});

test("ready при корректном ответе модели", async () => {
  const { status, body } = await post('{"text":"доставка"}');
  assert.equal(status, 200);
  assert.equal(body.status, "ready");
  assert.equal(body.topic, "delivery");
  assert.equal(typeof body.draft, "string");
  assert.notEqual(body.draft.trim(), "");
});

test("400 invalid_input при пустом/неверном вводе", async () => {
  for (const bad of ['{"text":""}', '{"text":"   "}', "{}", '{"text":123}', "{", "null"]) {
    const { status, body } = await post(bad);
    assert.equal(status, 400, `тело: ${bad}`);
    assert.deepEqual(body, { status: "invalid_input" }, `тело: ${bad}`);
  }
});