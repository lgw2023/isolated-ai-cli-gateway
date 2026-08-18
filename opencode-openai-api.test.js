"use strict";

process.env.OPENCODE_API_ALLOW_UNAUTHENTICATED = "1";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CHAT_TRANSPORT_SYSTEM,
  buildPrompt,
  chatCompletionChoice,
  chatFinishChoice,
  composeChatSystem,
  normalizeFinishReason,
  splitChatMessages,
} = require("./opencode-openai-api");
const {
  explicitTerminalFailure,
  terminalEvidence,
} = require("./opencode-backend");

test("chat authority messages stay out of the user transcript", () => {
  const messages = [
    { role: "system", text: "target persona" },
    { role: "developer", text: "target policy" },
    { role: "user", text: "set an alarm" },
    { role: "assistant", text: "previous answer" },
    { role: "user", text: "make it six" },
  ];
  const separated = splitChatMessages(messages);
  const prompt = buildPrompt({
    prior: "",
    instructionsText: "",
    messages: separated.dialogue,
    tokenLimit: 200,
  });

  assert.deepEqual(separated.authority.map((item) => item.role), ["system", "developer"]);
  assert.deepEqual(separated.dialogue.map((item) => item.role), ["user", "assistant", "user"]);
  assert.doesNotMatch(prompt, /target persona|target policy/);
  assert.match(prompt, /\[user\]\nset an alarm/);
});

test("chat system combines the fixed transport contract with client authority", () => {
  const system = composeChatSystem([
    { role: "system", text: "target persona" },
    { role: "developer", text: "target policy" },
  ]);

  assert.match(CHAT_TRANSPORT_SYSTEM, /pure-chat/);
  assert.match(system, /<transport_contract>/);
  assert.match(system, /<client_system>\ntarget persona/);
  assert.match(system, /<client_developer>\ntarget policy/);
});

test("non-streaming chat preserves and normalizes backend finish reasons", () => {
  const cases = [
    ["stop", "stop"],
    ["length", "length"],
    ["tool-calls", "tool_calls"],
    ["future-reason", "unknown"],
  ];
  for (const [raw, expected] of cases) {
    const choice = chatCompletionChoice("answer", raw);
    assert.equal(choice.finish_reason, expected);
    assert.equal(choice.opencode_finish_reason, raw);
  }
});

test("streaming chat preserves and normalizes backend finish reasons", () => {
  const cases = [
    ["stop", "stop"],
    ["max_tokens", "length"],
    ["tool_calls", "tool_calls"],
    [null, "unknown"],
  ];
  for (const [raw, expected] of cases) {
    const choice = chatFinishChoice(raw);
    assert.deepEqual(choice.delta, {});
    assert.equal(choice.finish_reason, expected);
    assert.equal(choice.opencode_finish_reason, raw);
    assert.equal(normalizeFinishReason(raw), expected);
  }
});

test("finish evidence is metadata-only and preserved on chat choices", () => {
  const response = {
    info: { finish: "unknown" },
    parts: [
      { type: "text", text: "sensitive answer body must not enter evidence" },
      { type: "step-finish", reason: "unknown" },
    ],
  };
  const evidence = terminalEvidence(response);
  assert.deepEqual(evidence, {
    info_finish: "unknown",
    step_finish_reasons: ["unknown"],
    explicit_error_present: false,
    error_part_count: 0,
    error_codes: [],
  });
  assert.doesNotMatch(JSON.stringify(evidence), /sensitive answer body/);
  assert.equal(explicitTerminalFailure(response), null);
  const choice = chatCompletionChoice("answer", "unknown", evidence);
  assert.equal(choice.finish_reason, "unknown");
  assert.deepEqual(choice.opencode_terminal_evidence, evidence);
});

test("only explicit backend timeout evidence becomes a retryable gateway error", () => {
  const timeout = explicitTerminalFailure({
    info: { finish: "unknown", error: { name: "TimeoutError" } },
    parts: [{ type: "step-finish", reason: "unknown" }],
  });
  assert.equal(timeout.status, 504);
  assert.equal(timeout.code, "opencode_generation_timeout");

  const other = explicitTerminalFailure({
    info: { finish: "unknown" },
    parts: [{ type: "error", error: { code: "provider_failed" } }],
  });
  assert.equal(other.status, 502);
  assert.equal(other.code, "opencode_generation_error");
});
