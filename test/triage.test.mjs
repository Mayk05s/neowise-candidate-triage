import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server.mjs";

const silent = { warn() {}, error() {} };
let server;
let base;

before(async () => {
  server = createApp({ log: silent });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

async function triage(body) {
  const response = await fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const MANUAL = { status: "manual_review", topic: null, draft: null };

test("a valid request returns topic and draft", async () => {
  const result = await triage({ text: "Когда будет доставка?" });
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "ready");
  assert.equal(result.body.topic, "delivery");
  assert.ok(result.body.draft.trim());
});

for (const [name, body] of [
  ["empty text", { text: "" }],
  ["whitespace text", { text: "   " }],
  ["missing text", {}],
  ["non-string text", { text: 42 }],
  ["null body", "null"],
  ["broken JSON", "{not json"],
]) {
  test(`invalid input: ${name} -> 400`, async () => {
    const result = await triage(body);
    assert.equal(result.status, 400);
    assert.deepEqual(result.body, { status: "invalid_input" });
  });
}

for (const tag of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`model failure ${tag} -> manual_review`, async () => {
    const result = await triage({ text: `Вопрос по цене ${tag}` });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, MANUAL);
  });
}

test("model timeout -> manual_review within the 300 ms limit", async () => {
  const started = Date.now();
  const result = await triage({ text: "Где мой заказ? [timeout]" });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, MANUAL);
  assert.ok(elapsed < 1000, `expected the server to stop waiting at ~300 ms, took ${elapsed} ms`);
});

test("a model that ignores the abort signal still times out", async () => {
  const hanging = createApp({ log: silent, timeoutMs: 50, classify: () => new Promise(() => {}) });
  await new Promise((resolve) => hanging.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${hanging.address().port}/api/triage`, {
      method: "POST",
      body: JSON.stringify({ text: "Привет" }),
    });
    assert.deepEqual(await response.json(), MANUAL);
  } finally {
    await new Promise((resolve) => hanging.close(resolve));
  }
});
