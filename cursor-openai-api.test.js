"use strict";

process.env.CURSOR_API_ALLOW_UNAUTHENTICATED = "1";
process.env.CURSOR_QA_MODEL = "auto";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  chatCompletionChoice,
  chatFinishChoice,
  chatUsage,
  responsesUsage,
} = require("./cursor-openai-api");

test("Cursor API labels backend-specific finish metadata", () => {
  const choice = chatCompletionChoice("answer", "stop");
  assert.equal(choice.finish_reason, "stop");
  assert.equal(choice.cursor_finish_reason, "stop");
  assert.equal(choice.opencode_finish_reason, undefined);

  const streamed = chatFinishChoice("length");
  assert.equal(streamed.finish_reason, "length");
  assert.equal(streamed.cursor_finish_reason, "length");
});

test("Cursor API uses null instead of invented zero token counts", () => {
  const unavailable = {
    available: false,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  assert.equal(responsesUsage(unavailable), null);
  assert.equal(chatUsage(unavailable), null);
});
