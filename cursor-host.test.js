"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildAgentArgs,
  buildPrompt,
  childEnvironment,
  parseAgentResult,
  parseModelList,
  validateMode,
  validateModel,
} = require("./cursor-host");

const settings = {
  defaultModel: "auto",
  defaultMode: "ask",
  workdir: "/tmp/cursor-qa-test",
};

test("Cursor invocation is fixed to read-only modes and sandboxing", () => {
  const args = buildAgentArgs({ model: "gpt-5.6-sol-low", mode: "ask" }, settings);
  assert.deepEqual(args, [
    "--print",
    "--output-format", "json",
    "--mode", "ask",
    "--sandbox", "enabled",
    "--trust",
    "--workspace", "/tmp/cursor-qa-test",
    "--model", "gpt-5.6-sol-low",
  ]);
  assert.equal(args.includes("--force"), false);
  assert.equal(args.includes("--yolo"), false);
  assert.throws(() => validateMode("agent"), /ask.*plan/);
});

test("child environment does not forward API keys or arbitrary secrets", () => {
  const env = childEnvironment({
    HOME: "/Users/test",
    PATH: "/usr/bin:/bin",
    CURSOR_API_ENDPOINT: "https://example.invalid",
    CURSOR_API_KEY: "do-not-forward",
    RANDOM_SECRET: "do-not-forward",
  });
  assert.equal(env.HOME, "/Users/test");
  assert.equal(env.CURSOR_API_ENDPOINT, "https://example.invalid");
  assert.equal(env.CURSOR_API_KEY, undefined);
  assert.equal(env.RANDOM_SECRET, undefined);
});

test("model parser accepts Cursor ids and extracts model inventory", () => {
  assert.equal(validateModel("auto"), "auto");
  assert.equal(validateModel("claude-opus-4-8[context=1m,effort=high,fast=false]"), "claude-opus-4-8[context=1m,effort=high,fast=false]");
  assert.throws(() => validateModel("bad\nmodel"), /model/);
  assert.deepEqual(parseModelList([
    "Available models",
    "",
    "auto - Auto (current, default)",
    "gpt-5.6-sol-low - GPT-5.6 Sol 1M Low",
    "auto - Auto duplicate",
    "Tip: use --model",
  ].join("\n")), ["auto", "gpt-5.6-sol-low"]);
});

test("Cursor JSON result and prompt envelope are normalized", () => {
  const result = parseAgentResult(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "hello",
    session_id: "session-1",
    request_id: "request-1",
    duration_ms: 123,
    duration_api_ms: 100,
  }), "auto");
  assert.equal(result.text, "hello");
  assert.equal(result.model, "auto");
  assert.equal(result.session_id, "session-1");
  assert.match(buildPrompt({ prompt: "question", system: "rules" }), /<system_instructions>[\s\S]*<user_request>/);
  assert.throws(() => parseAgentResult("not json", "auto"), /valid JSON/);
});
