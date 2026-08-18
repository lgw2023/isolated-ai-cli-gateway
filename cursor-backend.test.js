"use strict";

const http = require("node:http");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  listModels,
  runCursor,
  unknownUsage,
  validateModel,
} = require("./cursor-backend");

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("backend forwards text and token but reports unavailable usage honestly", async () => {
  await withServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer internal-token");
    if (req.url === "/run") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(body.prompt, "hello");
      assert.equal(body.model, "auto");
      assert.equal(body.mode, "ask");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "world", model: "auto", session_id: "s1", duration_ms: 42 }));
      return;
    }
    res.writeHead(404).end();
  }, async (baseUrl) => {
    const settings = { baseUrl, token: "internal-token", defaultModel: "auto", defaultMode: "ask", timeoutMs: 5000 };
    const result = await runCursor({ prompt: "hello", settings });
    assert.equal(result.text, "world");
    assert.equal(result.usage.available, false);
    assert.equal(result.durationMs, 42);
  });
});

test("backend exposes models and rejects unsupported implicit mappings", async () => {
  await withServer((req, res) => {
    assert.equal(req.url, "/models");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ models: ["auto", "gpt-5.6-sol-low"] }));
  }, async (baseUrl) => {
    const settings = { baseUrl, token: "token", defaultModel: "auto", defaultMode: "ask", timeoutMs: 5000 };
    assert.deepEqual(await listModels(settings), ["auto", "gpt-5.6-sol-low"]);
  });
  await assert.rejects(
    runCursor({
      prompt: "hello",
      variant: "high",
      settings: { baseUrl: "http://127.0.0.1:1", token: "x", defaultModel: "auto", defaultMode: "ask", timeoutMs: 1000 },
    }),
    /exact Cursor model id/,
  );
  assert.throws(() => validateModel(""), /model/);
  assert.equal(unknownUsage().available, false);
});
