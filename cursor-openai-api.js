#!/usr/bin/env node

"use strict";

const mappings = {
  CURSOR_API_HOST: "OPENCODE_API_HOST",
  CURSOR_API_PORT: "OPENCODE_API_PORT",
  CURSOR_QA_API_KEY: "OPENCODE_QA_API_KEY",
  CURSOR_QA_API_KEY_FILE: "OPENCODE_QA_API_KEY_FILE",
  CURSOR_API_ALLOW_UNAUTHENTICATED: "OPENCODE_API_ALLOW_UNAUTHENTICATED",
  CURSOR_API_MAX_BODY_BYTES: "OPENCODE_API_MAX_BODY_BYTES",
  CURSOR_API_MAX_CONCURRENCY: "OPENCODE_API_MAX_CONCURRENCY",
  CURSOR_API_MAX_QUEUE: "OPENCODE_API_MAX_QUEUE",
  CURSOR_API_RESPONSE_STORE_LIMIT: "OPENCODE_API_RESPONSE_STORE_LIMIT",
  CURSOR_API_RESPONSE_STORE_TTL_MS: "OPENCODE_API_RESPONSE_STORE_TTL_MS",
  CURSOR_QA_CHAT_SYSTEM: "OPENCODE_QA_CHAT_SYSTEM",
};
for (const [source, target] of Object.entries(mappings)) {
  if (process.env[source] !== undefined && process.env[target] === undefined) {
    process.env[target] = process.env[source];
  }
}
process.env.OPENCODE_API_PORT ||= "8002";
process.env.QA_BACKEND = "cursor";

const api = require("./opencode-openai-api");

if (require.main === module) {
  process.on("SIGTERM", () => api.shutdown("SIGTERM"));
  process.on("SIGINT", () => api.shutdown("SIGINT"));
  api.startServer();
}

module.exports = api;
