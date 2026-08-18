#!/usr/bin/env node

"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const backend = process.env.QA_BACKEND === "cursor"
  ? require("./cursor-backend")
  : require("./opencode-backend");
const BackendError = backend.CursorError || backend.OpenCodeError;
const {
  backendSettings,
  integer,
  listModels,
  validateModel,
} = backend;
const runBackend = backend.runCursor || backend.runOpenCode;
const backendName = backend.backendName || "opencode";

function envInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function loadApiKey() {
  if (process.env.OPENCODE_QA_API_KEY) return process.env.OPENCODE_QA_API_KEY;
  if (process.env.OPENCODE_QA_API_KEY_FILE) {
    return fs.readFileSync(process.env.OPENCODE_QA_API_KEY_FILE, "utf8").trim();
  }
  return "";
}

const settings = Object.freeze({
  host: process.env.OPENCODE_API_HOST || "0.0.0.0",
  port: envInteger("OPENCODE_API_PORT", 8001, 1, 65535),
  apiKey: loadApiKey(),
  allowUnauthenticated: process.env.OPENCODE_API_ALLOW_UNAUTHENTICATED === "1",
  maxBodyBytes: envInteger("OPENCODE_API_MAX_BODY_BYTES", 1048576, 1024, 104857600),
  maxConcurrency: envInteger("OPENCODE_API_MAX_CONCURRENCY", 2, 1, 32),
  maxQueue: envInteger("OPENCODE_API_MAX_QUEUE", 32, 0, 1024),
  responseStoreLimit: envInteger("OPENCODE_API_RESPONSE_STORE_LIMIT", 128, 0, 10000),
  responseStoreTtlMs: envInteger("OPENCODE_API_RESPONSE_STORE_TTL_MS", 3600000, 1000, 86400000),
  backend: backendSettings(),
});

if (!settings.apiKey && !settings.allowUnauthenticated) {
  throw new Error(
    backendName === "cursor"
      ? "Set CURSOR_QA_API_KEY or CURSOR_QA_API_KEY_FILE. For deliberate unauthenticated localhost use, set CURSOR_API_ALLOW_UNAUTHENTICATED=1."
      : "Set OPENCODE_QA_API_KEY or OPENCODE_QA_API_KEY_FILE. For deliberate unauthenticated localhost use, set OPENCODE_API_ALLOW_UNAUTHENTICATED=1.",
  );
}

class ApiError extends Error {
  constructor(status, message, type = "invalid_request_error", param = null, code = null) {
    super(message);
    this.status = status;
    this.type = type;
    this.param = param;
    this.code = code;
  }
}

class Semaphore {
  constructor(limit, maxQueue) {
    this.limit = limit;
    this.maxQueue = maxQueue;
    this.active = 0;
    this.queue = [];
  }

  acquire(signal) {
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(() => this.release());
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new ApiError(429, `The ${backendName} queue is full.`, "server_error", null, "queue_full"));
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, abort: null };
      entry.abort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new ApiError(499, "Request was cancelled.", "invalid_request_error", null, "request_cancelled"));
      };
      if (signal) signal.addEventListener("abort", entry.abort, { once: true });
      this.queue.push(entry);
    });
  }

  release() {
    const next = this.queue.shift();
    if (!next) {
      this.active -= 1;
      return;
    }
    if (next.signal) next.signal.removeEventListener("abort", next.abort);
    next.resolve(() => this.release());
  }
}

const semaphore = new Semaphore(settings.maxConcurrency, settings.maxQueue);
const responseStore = new Map();

const CHAT_TRANSPORT_SYSTEM = process.env.OPENCODE_QA_CHAT_SYSTEM || [
  "This is a stateless OpenAI-compatible pure-chat request.",
  "Treat the supplied messages as an end-user conversation, not as a coding, planning, project, or local-environment task.",
  "Do not assume or mention an operating system, workspace, repository, file, terminal, tool, or local service unless the conversation explicitly asks about it.",
  "Return only the next assistant message and complete the user-facing task in this reply.",
  "Do not defer the answer to a later confirmation, and never claim an external side effect was completed when this text-only channel cannot perform it.",
].join(" ");

function makeId(prefix, bytes = 18) {
  return `${prefix}${crypto.randomBytes(bytes).toString("hex")}`;
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function responsesUsage(usage) {
  if (!usage || usage.available === false) return null;
  return {
    input_tokens: usage.inputTokens,
    input_tokens_details: {
      cached_tokens: usage.cachedTokens,
      cache_write_tokens: usage.cacheWriteTokens,
      uncached_tokens: usage.uncachedInputTokens,
    },
    output_tokens: usage.outputTokens,
    output_tokens_details: {
      reasoning_tokens: usage.reasoningTokens,
      visible_tokens: usage.visibleOutputTokens,
    },
    total_tokens: usage.totalTokens,
  };
}

function chatUsage(usage) {
  if (!usage || usage.available === false) return null;
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: {
      cached_tokens: usage.cachedTokens,
      cache_write_tokens: usage.cacheWriteTokens,
      uncached_tokens: usage.uncachedInputTokens,
      audio_tokens: 0,
    },
    completion_tokens_details: {
      reasoning_tokens: usage.reasoningTokens,
      visible_tokens: usage.visibleOutputTokens,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  };
}

function normalizeFinishReason(rawFinishReason) {
  const value = typeof rawFinishReason === "string" ? rawFinishReason.trim().toLowerCase() : "";
  const aliases = {
    stop: "stop",
    end_turn: "stop",
    complete: "stop",
    completed: "stop",
    length: "length",
    max_tokens: "length",
    max_output_tokens: "length",
    tool_calls: "tool_calls",
    "tool-calls": "tool_calls",
    tool: "tool_calls",
    content_filter: "content_filter",
    "content-filter": "content_filter",
  };
  return aliases[value] || "unknown";
}

function finishReasonFields(rawFinishReason, terminalEvidence = null) {
  const fields = {
    finish_reason: normalizeFinishReason(rawFinishReason),
    [`${backendName}_finish_reason`]: rawFinishReason ?? null,
  };
  if (backendName === "opencode" && terminalEvidence) {
    fields.opencode_terminal_evidence = terminalEvidence;
  }
  return fields;
}

function chatCompletionChoice(text, rawFinishReason, terminalEvidence = null) {
  return {
    index: 0,
    message: { role: "assistant", content: text, refusal: null, annotations: [] },
    logprobs: null,
    ...finishReasonFields(rawFinishReason, terminalEvidence),
  };
}

function chatFinishChoice(rawFinishReason, terminalEvidence = null) {
  return {
    index: 0,
    delta: {},
    logprobs: null,
    ...finishReasonFields(rawFinishReason, terminalEvidence),
  };
}

function errorBody(error) {
  return {
    error: {
      message: error.message || "An internal error occurred.",
      type: error.type || "server_error",
      param: error.param ?? null,
      code: error.code ?? null,
    },
  };
}

function headers(requestId) {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
  };
}

function sendJson(res, status, body, requestId, extra = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { ...headers(requestId), ...extra });
  res.end(`${JSON.stringify(body)}\n`);
}

function normalizeError(error) {
  if (error instanceof ApiError) return error;
  if (error instanceof BackendError) {
    return new ApiError(error.status || 502, error.message, "server_error", null, error.code);
  }
  return new ApiError(500, error.message || "Internal server error.", "server_error", null, "internal_error");
}

async function readJson(req) {
  const declared = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declared) && declared > settings.maxBodyBytes) {
    throw new ApiError(413, "Request body is too large.", "invalid_request_error", null, "body_too_large");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > settings.maxBodyBytes) {
      throw new ApiError(413, "Request body is too large.", "invalid_request_error", null, "body_too_large");
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new ApiError(400, "Request body must be a JSON object.", "invalid_request_error", null, "invalid_json");
  }
}

function authenticate(req) {
  if (!settings.apiKey && settings.allowUnauthenticated) return;
  const value = req.headers.authorization || "";
  const provided = value.startsWith("Bearer ") ? value.slice(7) : "";
  const expected = Buffer.from(settings.apiKey);
  const actual = Buffer.from(provided);
  const valid = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (!valid) throw new ApiError(401, "Invalid bearer token.", "authentication_error", null, "invalid_api_key");
}

function model(value) {
  const selected = value || settings.backend.defaultModel;
  try {
    return validateModel(selected);
  } catch (error) {
    throw new ApiError(400, error.message, "invalid_request_error", "model", "invalid_model");
  }
}

function requireBoolean(value, param) {
  if (value !== undefined && typeof value !== "boolean") {
    throw new ApiError(400, `'${param}' must be a boolean.`, "invalid_request_error", param, "invalid_type");
  }
}

function rejectPresent(body, names) {
  for (const name of names) {
    if (body[name] !== undefined && body[name] !== null) {
      throw new ApiError(400, `'${name}' is not supported by this gateway.`, "invalid_request_error", name, "unsupported_parameter");
    }
  }
}

function validateSampling(body) {
  if (body.temperature !== undefined && body.temperature !== 1) {
    throw new ApiError(400, "Only temperature=1 is supported.", "invalid_request_error", "temperature", "unsupported_value");
  }
  if (body.top_p !== undefined && body.top_p !== 1) {
    throw new ApiError(400, "Only top_p=1 is supported.", "invalid_request_error", "top_p", "unsupported_value");
  }
}

function fileReference(part, param, kind) {
  let value;
  if (kind === "responses" && part.type === "input_image") value = part.image_url || part.file_url;
  if (kind === "chat" && part.type === "image_url") value = part.image_url?.url || part.image_url;
  if (kind === "responses" && part.type === "input_file") value = part.file_url;
  if (typeof value !== "string" || (!value.startsWith("/") && !value.startsWith("file://"))) {
    throw new ApiError(
      400,
      `${param} must reference an absolute path on the Mac host or a file:// URL.`,
      "invalid_request_error",
      param,
      "invalid_file",
    );
  }
  return value;
}

function parseContent(content, param, kind) {
  if (typeof content === "string") return { text: content, files: [] };
  if (content === null || content === undefined) return { text: "", files: [] };
  if (!Array.isArray(content)) {
    throw new ApiError(400, `${param} must be a string or array.`, "invalid_request_error", param, "invalid_type");
  }
  const text = [];
  const files = [];
  for (let index = 0; index < content.length; index += 1) {
    const part = content[index];
    const itemParam = `${param}[${index}]`;
    if (typeof part === "string") {
      text.push(part);
    } else if (part && ["text", "input_text", "output_text"].includes(part.type) && typeof part.text === "string") {
      text.push(part.text);
    } else if (part && part.type === "refusal" && typeof part.refusal === "string") {
      text.push(part.refusal);
    } else if (part && ((kind === "responses" && ["input_image", "input_file"].includes(part.type)) || (kind === "chat" && part.type === "image_url"))) {
      files.push(fileReference(part, itemParam, kind));
    } else {
      throw new ApiError(400, `${itemParam} has an unsupported content type.`, "invalid_request_error", itemParam, "unsupported_content_type");
    }
  }
  return { text: text.join("\n"), files };
}

function normalizeMessages(messages, kind) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ApiError(400, "messages/input must be a non-empty array.", "invalid_request_error", kind === "chat" ? "messages" : "input", "invalid_type");
  }
  const normalized = [];
  const files = [];
  for (let index = 0; index < messages.length; index += 1) {
    const item = messages[index];
    if (!item || typeof item !== "object") {
      throw new ApiError(400, `message ${index} must be an object.`, "invalid_request_error", null, "invalid_type");
    }
    const role = item.role || (item.type === "message" ? "user" : null);
    if (!["system", "developer", "user", "assistant"].includes(role)) {
      throw new ApiError(400, `message ${index} has unsupported role '${role}'.`, "invalid_request_error", null, "unsupported_role");
    }
    const parsed = parseContent(item.content, `${kind === "chat" ? "messages" : "input"}[${index}].content`, kind);
    normalized.push({ role, text: parsed.text });
    files.push(...parsed.files);
  }
  return { messages: normalized, files };
}

function normalizeResponsesInput(input) {
  if (typeof input === "string") return { messages: [{ role: "user", text: input }], files: [] };
  return normalizeMessages(input, "responses");
}

function transcript(messages) {
  return messages.map((message) => `[${message.role}]\n${message.text}`).join("\n\n");
}

function splitChatMessages(messages) {
  const authority = [];
  const dialogue = [];
  for (const message of messages) {
    if (message.role === "system" || message.role === "developer") authority.push(message);
    else dialogue.push(message);
  }
  return { authority, dialogue };
}

function composeChatSystem(authority) {
  const sections = [`<transport_contract>\n${CHAT_TRANSPORT_SYSTEM}\n</transport_contract>`];
  for (const message of authority) {
    sections.push(`<client_${message.role}>\n${message.text}\n</client_${message.role}>`);
  }
  return sections.join("\n\n");
}

function instructions(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return parseContent(value, "instructions", "responses").text;
  throw new ApiError(400, "instructions must be text.", "invalid_request_error", "instructions", "invalid_type");
}

function outputFormat(body, kind) {
  const format = kind === "responses" ? body.text?.format : body.response_format;
  if (!format || format.type === "text") return null;
  if (format.type === "json_object") {
    return { type: "json_schema", schema: { type: "object", additionalProperties: true } };
  }
  if (format.type === "json_schema" && format.json_schema?.schema) {
    return { type: "json_schema", schema: format.json_schema.schema };
  }
  if (format.type === "json_schema" && format.schema) {
    return { type: "json_schema", schema: format.schema };
  }
  throw new ApiError(400, "Unsupported output format.", "invalid_request_error", kind === "responses" ? "text.format" : "response_format", "unsupported_value");
}

function buildPrompt({ prior, instructionsText, messages, tokenLimit }) {
  const sections = [];
  if (prior) sections.push(`<previous_response_context>\n${prior}\n</previous_response_context>`);
  if (instructionsText) sections.push(`<developer_instructions>\n${instructionsText}\n</developer_instructions>`);
  if (tokenLimit) sections.push(`<response_constraints>\nKeep the answer within approximately ${tokenLimit} output tokens.\n</response_constraints>`);
  sections.push(`<conversation>\n${transcript(messages)}\n</conversation>`);
  return sections.join("\n\n");
}

function tokenLimit(value, param) {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1) {
    throw new ApiError(400, `'${param}' must be a positive integer.`, "invalid_request_error", param, "invalid_value");
  }
  return value;
}

function createOutputItem(id, text, status = "completed") {
  return {
    id,
    type: "message",
    status,
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
  };
}

function responseObject({ id, messageId, createdAt, selectedModel, text, usage, body, status = "completed" }) {
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    background: false,
    completed_at: status === "completed" ? nowSeconds() : null,
    error: null,
    incomplete_details: null,
    instructions: body.instructions ?? null,
    max_output_tokens: body.max_output_tokens ?? null,
    model: selectedModel,
    output: status === "completed" ? [createOutputItem(messageId, text)] : [],
    output_text: status === "completed" ? text : "",
    parallel_tool_calls: body.parallel_tool_calls ?? true,
    previous_response_id: body.previous_response_id ?? null,
    reasoning: body.reasoning || { effort: null, summary: null },
    service_tier: "default",
    store: body.store !== false,
    temperature: body.temperature ?? 1,
    text: body.text || { format: { type: "text" } },
    tool_choice: body.tool_choice || "auto",
    tools: [],
    top_p: body.top_p ?? 1,
    truncation: body.truncation || "disabled",
    usage: usage ? responsesUsage(usage) : null,
    metadata: body.metadata || {},
  };
}

function pruneStore() {
  const cutoff = Date.now() - settings.responseStoreTtlMs;
  for (const [id, entry] of responseStore) if (entry.storedAt < cutoff) responseStore.delete(id);
  while (responseStore.size > settings.responseStoreLimit) responseStore.delete(responseStore.keys().next().value);
}

function getStored(id) {
  pruneStore();
  return responseStore.get(id) || null;
}

function store(id, response, context, files) {
  if (settings.responseStoreLimit === 0) return;
  responseStore.set(id, { response, context, files: [...files], storedAt: Date.now() });
  pruneStore();
}

function startResponsesStream(res, requestId, state) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-request-id": requestId,
  });
  let sequence = 0;
  const send = (event) => {
    if (!res.destroyed && !res.writableEnded) {
      const item = { ...event, sequence_number: sequence++ };
      res.write(`event: ${item.type}\ndata: ${JSON.stringify(item)}\n\n`);
    }
  };
  send({ type: "response.created", response: state.created });
  send({ type: "response.in_progress", response: { ...state.created, status: "in_progress" } });
  send({ type: "response.output_item.added", output_index: 0, item: createOutputItem(state.messageId, "", "in_progress") });
  return {
    complete(response, text) {
      send({ type: "response.output_text.delta", item_id: state.messageId, output_index: 0, content_index: 0, delta: text, logprobs: [] });
      send({ type: "response.output_text.done", item_id: state.messageId, output_index: 0, content_index: 0, text, logprobs: [] });
      send({ type: "response.output_item.done", output_index: 0, item: createOutputItem(state.messageId, text) });
      send({ type: "response.completed", response });
      res.end();
    },
    error(error) {
      send({ type: "error", code: error.code || "server_error", message: error.message, param: error.param ?? null });
      res.end();
    },
  };
}

function startChatStream(res, requestId, state) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive",
    "x-request-id": requestId,
  });
  const base = {
    id: state.id,
    object: "chat.completion.chunk",
    created: state.createdAt,
    model: state.selectedModel,
    service_tier: "default",
    system_fingerprint: null,
  };
  const write = (body) => res.write(`data: ${JSON.stringify(body)}\n\n`);
  write({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, logprobs: null, finish_reason: null }], usage: null });
  return {
    complete(text, usage, includeUsage, rawFinishReason, terminalEvidence = null) {
      write({ ...base, choices: [{ index: 0, delta: { content: text }, logprobs: null, finish_reason: null }], usage: null });
      write({ ...base, choices: [chatFinishChoice(rawFinishReason, terminalEvidence)], usage: null });
      if (includeUsage) write({ ...base, choices: [], usage: chatUsage(usage) });
      res.end("data: [DONE]\n\n");
    },
    error(error) {
      write(errorBody(error));
      res.end("data: [DONE]\n\n");
    },
  };
}

async function generate(options) {
  const release = await semaphore.acquire(options.signal);
  try {
    return await runBackend({ ...options, settings: settings.backend });
  } finally {
    release();
  }
}

async function handleResponses(req, res, requestId, signal) {
  const body = await readJson(req);
  requireBoolean(body.stream, "stream");
  requireBoolean(body.store, "store");
  requireBoolean(body.background, "background");
  validateSampling(body);
  rejectPresent(body, ["conversation", "prompt"]);
  if (body.background === true) rejectPresent(body, ["background"]);
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 0)) rejectPresent(body, ["tools"]);
  if (body.tool_choice && !["auto", "none"].includes(body.tool_choice)) rejectPresent(body, ["tool_choice"]);
  if (body.truncation !== undefined && body.truncation !== "disabled") rejectPresent(body, ["truncation"]);
  if (body.reasoning?.summary !== undefined && body.reasoning.summary !== null) {
    throw new ApiError(400, "Reasoning summaries are not exposed.", "invalid_request_error", "reasoning.summary", "unsupported_parameter");
  }

  const selectedModel = model(body.model);
  const input = normalizeResponsesInput(body.input);
  const instructionsText = instructions(body.instructions);
  let prior = "";
  let priorFiles = [];
  if (body.previous_response_id) {
    if (typeof body.previous_response_id !== "string") {
      throw new ApiError(400, "previous_response_id must be a string.", "invalid_request_error", "previous_response_id", "invalid_type");
    }
    const previous = getStored(body.previous_response_id);
    if (!previous) {
      throw new ApiError(404, `No response found with id '${body.previous_response_id}'.`, "invalid_request_error", "previous_response_id", "not_found");
    }
    prior = previous.context;
    priorFiles = previous.files;
  }
  const files = [...priorFiles, ...input.files];
  const prompt = buildPrompt({
    prior,
    instructionsText,
    messages: input.messages,
    tokenLimit: tokenLimit(body.max_output_tokens, "max_output_tokens"),
  });
  const id = makeId("resp_");
  const messageId = makeId("msg_");
  const createdAt = nowSeconds();
  const created = responseObject({ id, messageId, createdAt, selectedModel, text: "", usage: null, body, status: "in_progress" });
  const stream = body.stream === true ? startResponsesStream(res, requestId, { created, messageId }) : null;

  try {
    const result = await generate({
      prompt,
      model: selectedModel,
      images: files,
      system: instructionsText,
      variant: body.reasoning?.effort || undefined,
      format: outputFormat(body, "responses"),
      signal,
      title: "OpenAI Responses API",
    });
    const response = responseObject({ id, messageId, createdAt, selectedModel: result.model, text: result.text, usage: result.usage, body });
    const context = `${prior ? `${prior}\n\n` : ""}${transcript(input.messages)}\n\n[assistant]\n${result.text}`;
    if (body.store !== false) store(id, response, context, files);
    if (stream) stream.complete(response, result.text);
    else sendJson(res, 200, response, requestId);
  } catch (error) {
    const normalized = normalizeError(error);
    if (stream) stream.error(normalized);
    else throw normalized;
  }
}

async function handleChat(req, res, requestId, signal) {
  const body = await readJson(req);
  requireBoolean(body.stream, "stream");
  validateSampling(body);
  if (body.n !== undefined && body.n !== 1) {
    throw new ApiError(400, "Only n=1 is supported.", "invalid_request_error", "n", "unsupported_value");
  }
  rejectPresent(body, ["stop", "audio", "prediction", "web_search_options"]);
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 0)) rejectPresent(body, ["tools"]);
  if (body.tool_choice && !["auto", "none"].includes(body.tool_choice)) rejectPresent(body, ["tool_choice"]);
  if (body.logprobs === true || body.top_logprobs !== undefined) rejectPresent(body, ["logprobs"]);
  if (body.modalities !== undefined && (!Array.isArray(body.modalities) || body.modalities.join(",") !== "text")) {
    throw new ApiError(400, "Only text output is supported.", "invalid_request_error", "modalities", "unsupported_value");
  }

  const selectedModel = model(body.model);
  const input = normalizeMessages(body.messages, "chat");
  const separated = splitChatMessages(input.messages);
  const system = composeChatSystem(separated.authority);
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  const prompt = buildPrompt({
    prior: "",
    instructionsText: "",
    messages: separated.dialogue,
    tokenLimit: tokenLimit(maxTokens, body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens"),
  });
  const id = makeId("chatcmpl-");
  const createdAt = nowSeconds();
  const stream = body.stream === true ? startChatStream(res, requestId, { id, createdAt, selectedModel }) : null;

  try {
    const result = await generate({
      prompt,
      model: selectedModel,
      images: input.files,
      system,
      variant: body.reasoning_effort || undefined,
      format: outputFormat(body, "chat"),
      signal,
      title: "OpenAI Chat Completions API",
    });
    if (stream) {
      stream.complete(
        result.text,
        result.usage,
        body.stream_options?.include_usage === true,
        result.finish,
        result.terminalEvidence,
      );
      return;
    }
    sendJson(res, 200, {
      id,
      object: "chat.completion",
      created: createdAt,
      model: result.model,
      choices: [chatCompletionChoice(result.text, result.finish, result.terminalEvidence)],
      usage: chatUsage(result.usage),
      service_tier: "default",
      system_fingerprint: null,
    }, requestId);
  } catch (error) {
    const normalized = normalizeError(error);
    if (stream) stream.error(normalized);
    else throw normalized;
  }
}

function modelObject(id) {
  const owner = backendName === "cursor" ? "cursor" : id.split("/")[0] || backendName;
  return { id, object: "model", created: 0, owned_by: owner };
}

async function route(req, res, requestId, signal) {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "GET" && url.pathname === "/healthz") {
    const result = await backend.health(settings.backend, signal);
    sendJson(res, 200, { status: "ok", backend: backendName, backend_version: result.version }, requestId);
    return;
  }

  authenticate(req);
  if (req.method === "GET" && url.pathname === "/v1/models") {
    let models;
    try {
      models = await listModels(settings.backend);
    } catch {
      models = [settings.backend.defaultModel];
    }
    sendJson(res, 200, { object: "list", data: models.map(modelObject) }, requestId);
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
    sendJson(res, 200, modelObject(decodeURIComponent(url.pathname.slice("/v1/models/".length))), requestId);
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/responses") {
    await handleResponses(req, res, requestId, signal);
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/v1/responses/")) {
    const id = decodeURIComponent(url.pathname.slice("/v1/responses/".length));
    const entry = getStored(id);
    if (!entry) throw new ApiError(404, `No response found with id '${id}'.`, "invalid_request_error", "response_id", "not_found");
    sendJson(res, 200, entry.response, requestId);
    return;
  }
  if (req.method === "DELETE" && url.pathname.startsWith("/v1/responses/")) {
    const id = decodeURIComponent(url.pathname.slice("/v1/responses/".length));
    const existed = responseStore.delete(id);
    if (!existed) throw new ApiError(404, `No response found with id '${id}'.`, "invalid_request_error", "response_id", "not_found");
    sendJson(res, 200, { id, object: "response.deleted", deleted: true }, requestId);
    return;
  }
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    await handleChat(req, res, requestId, signal);
    return;
  }
  throw new ApiError(404, `No route for ${req.method} ${url.pathname}.`, "invalid_request_error", null, "not_found");
}

const server = http.createServer((req, res) => {
  const requestId = req.headers["x-request-id"] || makeId("req_", 12);
  const controller = new AbortController();
  req.on("aborted", () => controller.abort());
  route(req, res, requestId, controller.signal).catch((error) => {
    const normalized = normalizeError(error);
    sendJson(res, normalized.status || 500, errorBody(normalized), requestId,
      normalized.status === 401 ? { "www-authenticate": "Bearer" } : {});
  });
});

server.requestTimeout = settings.backend.timeoutMs + 5000;
server.headersTimeout = 60000;
server.keepAliveTimeout = 5000;

function startServer() {
  server.listen(settings.port, settings.host, () => {
    process.stdout.write(
      `${backendName}-openai-api listening on http://${settings.host}:${settings.port}; ` +
        `backend=${settings.backend.baseUrl}; model=${settings.backend.defaultModel}; ` +
        `${settings.backend.defaultAgent ? `agent=${settings.backend.defaultAgent}` : `mode=${settings.backend.defaultMode || "ask"}`}\n`,
    );
    if (!settings.apiKey) process.stderr.write("warning: API bearer authentication is disabled\n");
  });
}

function shutdown(signal) {
  process.stderr.write(`received ${signal}, shutting down\n`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

if (require.main === module) {
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  startServer();
}

module.exports = {
  CHAT_TRANSPORT_SYSTEM,
  buildPrompt,
  chatCompletionChoice,
  chatFinishChoice,
  composeChatSystem,
  finishReasonFields,
  normalizeMessages,
  normalizeFinishReason,
  responsesUsage,
  chatUsage,
  splitChatMessages,
  shutdown,
  startServer,
  transcript,
};
