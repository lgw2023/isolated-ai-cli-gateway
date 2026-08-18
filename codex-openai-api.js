#!/usr/bin/env node

"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { fileURLToPath } = require("node:url");
const { spawn } = require("node:child_process");

function loadApiKey() {
  if (process.env.CODEX_QA_API_KEY) return process.env.CODEX_QA_API_KEY;
  if (process.env.CODEX_QA_API_KEY_FILE) {
    try {
      const value = fsSync.readFileSync(process.env.CODEX_QA_API_KEY_FILE, "utf8").trim();
      if (!value) throw new Error("file is empty");
      return value;
    } catch (error) {
      throw new Error(`Unable to read CODEX_QA_API_KEY_FILE: ${error.message}`);
    }
  }
  return "";
}

function envInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

const settings = Object.freeze({
  host: process.env.CODEX_API_HOST || "0.0.0.0",
  port: envInteger("CODEX_API_PORT", 8000, 1, 65535),
  apiKey: loadApiKey(),
  allowUnauthenticated: process.env.CODEX_API_ALLOW_UNAUTHENTICATED === "1",
  codexBin: process.env.CODEX_API_CODEX_BIN || "/usr/local/bin/codex-real",
  workdir: process.env.CODEX_API_WORKDIR || "/work",
  defaultModel: process.env.CODEX_API_DEFAULT_MODEL || "gpt-5.6-sol",
  maxBodyBytes: envInteger("CODEX_API_MAX_BODY_BYTES", 1024 * 1024, 1024, 64 * 1024 * 1024),
  requestTimeoutMs: envInteger("CODEX_API_REQUEST_TIMEOUT_MS", 15 * 60 * 1000, 1000, 60 * 60 * 1000),
  maxConcurrency: envInteger("CODEX_API_MAX_CONCURRENCY", 2, 1, 64),
  maxQueue: envInteger("CODEX_API_MAX_QUEUE", 32, 0, 4096),
  responseStoreLimit: envInteger("CODEX_API_RESPONSE_STORE_LIMIT", 128, 0, 10000),
  responseStoreTtlMs: envInteger("CODEX_API_RESPONSE_STORE_TTL_MS", 60 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
});

class ApiError extends Error {
  constructor(status, message, type = "invalid_request_error", param = null, code = null) {
    super(message);
    this.name = "ApiError";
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
    if (signal?.aborted) {
      return Promise.reject(new ApiError(499, "Request was cancelled.", "invalid_request_error", null, "request_cancelled"));
    }
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve(this.releaseFactory());
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new ApiError(429, "The Codex gateway request queue is full.", "rate_limit_error", null, "rate_limit_exceeded"));
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index !== -1) this.queue.splice(index, 1);
          reject(new ApiError(499, "Request was cancelled.", "invalid_request_error", null, "request_cancelled"));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  releaseFactory() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      while (this.queue.length > 0) {
        const entry = this.queue.shift();
        if (entry.signal?.aborted) continue;
        if (entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
        this.active += 1;
        entry.resolve(this.releaseFactory());
        break;
      }
    };
  }
}

const semaphore = new Semaphore(settings.maxConcurrency, settings.maxQueue);
const responseStore = new Map();

if (!settings.apiKey && !settings.allowUnauthenticated) {
  throw new Error("Set CODEX_QA_API_KEY or CODEX_QA_API_KEY_FILE. To deliberately disable authentication, set CODEX_API_ALLOW_UNAUTHENTICATED=1.");
}

function makeId(prefix, bytes = 18) {
  return `${prefix}${crypto.randomBytes(bytes).toString("hex")}`;
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function integer(value) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function usageFromCodex(raw = {}) {
  const inputTokens = integer(raw.input_tokens);
  const cachedTokens = integer(raw.cached_input_tokens);
  const cacheWriteTokens = integer(raw.cache_write_input_tokens);
  const outputTokens = integer(raw.output_tokens);
  const reasoningTokens = integer(raw.reasoning_output_tokens);
  return {
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function responsesUsage(usage) {
  return {
    input_tokens: usage.inputTokens,
    input_tokens_details: {
      cached_tokens: usage.cachedTokens,
      cache_write_tokens: usage.cacheWriteTokens,
    },
    output_tokens: usage.outputTokens,
    output_tokens_details: {
      reasoning_tokens: usage.reasoningTokens,
    },
    total_tokens: usage.totalTokens,
  };
}

function chatUsage(usage) {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: {
      cached_tokens: usage.cachedTokens,
      cache_write_tokens: usage.cacheWriteTokens,
      audio_tokens: 0,
    },
    completion_tokens_details: {
      reasoning_tokens: usage.reasoningTokens,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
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

function standardHeaders(requestId) {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
  };
}

function sendJson(res, status, body, requestId, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    ...standardHeaders(requestId),
    ...extraHeaders,
    "content-length": Buffer.byteLength(encoded),
  });
  res.end(encoded);
}

function sendError(res, error, requestId) {
  const apiError = error instanceof ApiError
    ? error
    : new ApiError(500, "The Codex gateway encountered an internal error.", "server_error", null, "server_error");
  sendJson(res, apiError.status === 499 ? 400 : apiError.status, errorBody(apiError), requestId);
}

async function readJson(req) {
  const declaredLength = Number.parseInt(req.headers["content-length"] || "0", 10);
  if (Number.isFinite(declaredLength) && declaredLength > settings.maxBodyBytes) {
    throw new ApiError(413, "Request body is too large.", "invalid_request_error", null, "request_too_large");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > settings.maxBodyBytes) {
      throw new ApiError(413, "Request body is too large.", "invalid_request_error", null, "request_too_large");
    }
    chunks.push(chunk);
  }
  if (size === 0) {
    throw new ApiError(400, "Request body must be valid JSON.", "invalid_request_error", null, "invalid_json");
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new ApiError(400, "Request body must be valid JSON.", "invalid_request_error", null, "invalid_json");
  }
}

function authenticate(req) {
  if (!settings.apiKey && settings.allowUnauthenticated) return;
  const authorization = req.headers.authorization || "";
  const expected = `Bearer ${settings.apiKey}`;
  const suppliedBuffer = Buffer.from(authorization);
  const expectedBuffer = Buffer.from(expected);
  const valid = suppliedBuffer.length === expectedBuffer.length
    && crypto.timingSafeEqual(suppliedBuffer, expectedBuffer);
  if (!valid) {
    throw new ApiError(401, "Incorrect API key provided.", "authentication_error", null, "invalid_api_key");
  }
}

function validateModel(model) {
  if (typeof model !== "string" || model.length === 0) {
    throw new ApiError(400, "Missing required parameter: 'model'.", "invalid_request_error", "model", "missing_required_parameter");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model)) {
    throw new ApiError(400, "Invalid model identifier.", "invalid_request_error", "model", "invalid_value");
  }
  return model === "codex" ? settings.defaultModel : model;
}

function requireBoolean(value, name) {
  if (value !== undefined && typeof value !== "boolean") {
    throw new ApiError(400, `'${name}' must be a boolean.`, "invalid_request_error", name, "invalid_type");
  }
}

function rejectIfPresent(body, names, predicate = (value) => value !== undefined && value !== null) {
  for (const name of names) {
    if (predicate(body[name])) {
      throw new ApiError(400, `Parameter '${name}' is not supported by this Codex compatibility gateway.`, "invalid_request_error", name, "unsupported_parameter");
    }
  }
}

function validateCommonSampling(body) {
  if (body.temperature !== undefined && body.temperature !== 1) {
    throw new ApiError(400, "Only the default temperature of 1 is supported.", "invalid_request_error", "temperature", "unsupported_value");
  }
  if (body.top_p !== undefined && body.top_p !== 1) {
    throw new ApiError(400, "Only the default top_p of 1 is supported.", "invalid_request_error", "top_p", "unsupported_value");
  }
}

function localImagePath(reference, param) {
  let value = reference;
  if (reference && typeof reference === "object" && !Array.isArray(reference)) {
    value = reference.url;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new ApiError(400, `A local image path is required in '${param}'.`, "invalid_request_error", param, "missing_required_parameter");
  }

  let imagePath = value;
  if (value.startsWith("file:")) {
    try {
      imagePath = fileURLToPath(value);
    } catch {
      throw new ApiError(400, `Invalid file URL in '${param}'.`, "invalid_request_error", param, "invalid_value");
    }
  }
  if (!path.isAbsolute(imagePath)) {
    throw new ApiError(400, `Only container-visible absolute local image paths are supported in '${param}'.`, "invalid_request_error", param, "unsupported_image_url");
  }
  return path.normalize(imagePath);
}

function contentFromPart(part, param, kind) {
  if (typeof part === "string") return { text: part, images: [] };
  if (!part || typeof part !== "object") {
    throw new ApiError(400, `Unsupported content in '${param}'.`, "invalid_request_error", param, "invalid_value");
  }
  if (["text", "input_text", "output_text"].includes(part.type) && typeof part.text === "string") {
    return { text: part.text, images: [] };
  }
  if (part.type === "refusal" && typeof part.refusal === "string") {
    return { text: part.refusal, images: [] };
  }
  if (kind === "responses" && part.type === "input_image") {
    if (part.image_url === undefined && part.file_id !== undefined) {
      throw new ApiError(400, "OpenAI file_id image references are not supported; use a container-visible absolute local path in image_url.", "invalid_request_error", `${param}.file_id`, "unsupported_parameter");
    }
    const image = localImagePath(part.image_url, `${param}.image_url`);
    return { text: "[attached local image]", images: [image] };
  }
  if (kind === "chat" && part.type === "image_url") {
    const image = localImagePath(part.image_url, `${param}.image_url`);
    return { text: "[attached local image]", images: [image] };
  }
  throw new ApiError(400, `Unsupported content type in '${param}'.`, "invalid_request_error", param, "unsupported_content_type");
}

function contentFromContent(content, param, kind = "text") {
  if (typeof content === "string") return { text: content, images: [] };
  if (content === null || content === undefined) return { text: "", images: [] };
  const parts = Array.isArray(content) ? content : [content];
  const normalized = parts.map((part, index) => contentFromPart(part, `${param}[${index}]`, kind));
  return {
    text: normalized.map((part) => part.text).join(""),
    images: normalized.flatMap((part) => part.images),
  };
}

function textFromContent(content, param) {
  return contentFromContent(content, param).text;
}

function normalizeResponseInput(input) {
  if (typeof input === "string") return { messages: [{ role: "user", text: input }], images: [] };
  if (!Array.isArray(input) || input.length === 0) {
    throw new ApiError(400, "Missing required parameter: 'input'.", "invalid_request_error", "input", "missing_required_parameter");
  }
  const images = [];
  const messages = input.map((item, index) => {
    if (typeof item === "string") return { role: "user", text: item };
    if (!item || typeof item !== "object") {
      throw new ApiError(400, `Invalid input item at index ${index}.`, "invalid_request_error", "input", "invalid_value");
    }
    if (item.type && item.type !== "message") {
      throw new ApiError(400, `Input item type '${item.type}' is not supported.`, "invalid_request_error", "input", "unsupported_content_type");
    }
    const role = item.role || "user";
    if (!["developer", "system", "user", "assistant"].includes(role)) {
      throw new ApiError(400, `Input role '${role}' is not supported.`, "invalid_request_error", "input", "unsupported_value");
    }
    const content = contentFromContent(item.content, `input[${index}].content`, "responses");
    images.push(...content.images);
    return { role, text: content.text };
  });
  return { messages, images };
}

function normalizeChatMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ApiError(400, "Missing required parameter: 'messages'.", "invalid_request_error", "messages", "missing_required_parameter");
  }
  const images = [];
  const normalizedMessages = messages.map((message, index) => {
    if (!message || typeof message !== "object") {
      throw new ApiError(400, `Invalid message at index ${index}.`, "invalid_request_error", "messages", "invalid_value");
    }
    const role = message.role;
    if (!["developer", "system", "user", "assistant", "tool", "function"].includes(role)) {
      throw new ApiError(400, `Message role '${role}' is not supported.`, "invalid_request_error", "messages", "unsupported_value");
    }
    const name = typeof message.name === "string" ? ` name=${JSON.stringify(message.name)}` : "";
    const toolCallId = typeof message.tool_call_id === "string" ? ` tool_call_id=${JSON.stringify(message.tool_call_id)}` : "";
    const content = contentFromContent(message.content, `messages[${index}].content`, "chat");
    images.push(...content.images);
    return { role, label: `${role}${name}${toolCallId}`, text: content.text };
  });
  return { messages: normalizedMessages, images };
}

async function validateLocalImages(images) {
  for (const image of images) {
    let stat;
    try {
      stat = await fs.stat(image);
      await fs.access(image, fsSync.constants.R_OK);
    } catch {
      throw new ApiError(400, `Local image is missing or unreadable inside the container: ${image}`, "invalid_request_error", "image_url", "invalid_image");
    }
    if (!stat.isFile()) {
      throw new ApiError(400, `Local image path is not a regular file: ${image}`, "invalid_request_error", "image_url", "invalid_image");
    }
  }
}

function transcript(messages) {
  return messages.map((message) => `[${message.label || message.role}]\n${message.text}`).join("\n\n");
}

function normalizeInstructions(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((part) => textFromContent(part, "instructions")).join("\n");
  throw new ApiError(400, "'instructions' must contain text.", "invalid_request_error", "instructions", "invalid_type");
}

function extractOutputFormat(body, kind) {
  let format;
  if (kind === "responses") format = body.text?.format;
  else format = body.response_format;
  if (!format) return { schema: null, instruction: "" };
  if (format.type === "text") return { schema: null, instruction: "" };
  if (format.type === "json_object") {
    return { schema: null, instruction: "Return the final answer as one valid JSON object and no surrounding prose." };
  }
  if (format.type === "json_schema") {
    const definition = kind === "responses" ? format : format.json_schema;
    const schema = definition?.schema;
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
      throw new ApiError(400, "A JSON Schema object is required.", "invalid_request_error", kind === "responses" ? "text.format.schema" : "response_format.json_schema.schema", "missing_required_parameter");
    }
    return { schema, instruction: "Return only the value required by the supplied JSON Schema." };
  }
  throw new ApiError(400, `Response format '${format.type}' is not supported.`, "invalid_request_error", kind === "responses" ? "text.format" : "response_format", "unsupported_value");
}

function normalizeEffort(value) {
  if (value === undefined || value === null) return null;
  const allowed = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  if (!allowed.has(value)) {
    throw new ApiError(400, "Invalid reasoning effort.", "invalid_request_error", "reasoning.effort", "invalid_value");
  }
  return value;
}

function normalizeVerbosity(value, param) {
  if (value === undefined || value === null) return null;
  if (!["low", "medium", "high"].includes(value)) {
    throw new ApiError(400, "Invalid verbosity value.", "invalid_request_error", param, "invalid_value");
  }
  return value;
}

function tokenLimitInstruction(value, param) {
  if (value === undefined || value === null) return "";
  if (!Number.isInteger(value) || value < 1) {
    throw new ApiError(400, `'${param}' must be a positive integer.`, "invalid_request_error", param, "invalid_value");
  }
  return `Keep the final answer within approximately ${value} output tokens. This is a soft compatibility limit.`;
}

function buildPrompt({ instructions, messages, formatInstruction, tokenInstruction, previousContext }) {
  const sections = [];
  if (previousContext) sections.push(`<previous_response_context>\n${previousContext}\n</previous_response_context>`);
  if (instructions) sections.push(`<developer_instructions>\n${instructions}\n</developer_instructions>`);
  sections.push(`<conversation>\n${transcript(messages)}\n</conversation>`);
  const constraints = [formatInstruction, tokenInstruction].filter(Boolean);
  if (constraints.length) sections.push(`<response_constraints>\n${constraints.join("\n")}\n</response_constraints>`);
  sections.push("Respond to the conversation with only the final assistant answer.");
  return sections.join("\n\n");
}

function tomlString(value) {
  return JSON.stringify(value);
}

async function executeCodex({ prompt, model, reasoningEffort, verbosity, schema, images = [], signal, onText }) {
  const release = await semaphore.acquire(signal);
  let schemaDir = null;
  try {
    const args = [
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "--sandbox", "read-only",
      "--ignore-user-config",
      "--ignore-rules",
      "--color", "never",
      "--model", model,
    ];
    if (reasoningEffort) args.push("--config", `model_reasoning_effort=${tomlString(reasoningEffort)}`);
    if (verbosity) args.push("--config", `model_verbosity=${tomlString(verbosity)}`);
    for (const image of images) args.push("--image", image);
    if (schema) {
      schemaDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-api-schema-"));
      const schemaPath = path.join(schemaDir, "output-schema.json");
      await fs.writeFile(schemaPath, `${JSON.stringify(schema)}\n`, { mode: 0o600 });
      args.push("--output-schema", schemaPath);
    }
    args.push("-");

    return await new Promise((resolve, reject) => {
      const child = spawn(settings.codexBin, args, {
        cwd: settings.workdir,
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let settled = false;
      let finalText = "";
      let usage = null;
      let codexError = null;
      let stderr = "";
      let threadId = null;

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", abort);
        fn(value);
      };
      const abort = () => {
        child.kill("SIGTERM");
        finish(reject, new ApiError(499, "Request was cancelled.", "invalid_request_error", null, "request_cancelled"));
      };
      if (signal) signal.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish(reject, new ApiError(504, "The Codex request timed out.", "server_error", null, "request_timeout"));
      }, settings.requestTimeoutMs);

      child.on("error", (error) => {
        finish(reject, new ApiError(500, `Unable to start Codex: ${error.message}`, "server_error", null, "codex_start_failed"));
      });
      child.stderr.on("data", (chunk) => {
        if (stderr.length < 65536) stderr += chunk.toString("utf8").slice(0, 65536 - stderr.length);
      });

      const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on("line", (line) => {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event.type === "thread.started") threadId = event.thread_id || null;
        if (event.type === "item.completed" && event.item?.type === "agent_message") {
          finalText = typeof event.item.text === "string" ? event.item.text : "";
          if (onText) onText(finalText);
        }
        if (event.type === "turn.completed") usage = usageFromCodex(event.usage);
        if (event.type === "turn.failed" || event.type === "error") {
          codexError = event.error?.message || event.message || "Codex reported an error.";
        }
      });

      child.on("close", (code, childSignal) => {
        if (settled) return;
        if (code !== 0 || codexError) {
          const detail = codexError || stderr.trim().split("\n").slice(-3).join(" ") || `Codex exited with ${childSignal || code}`;
          finish(reject, new ApiError(502, `Codex generation failed: ${detail}`, "server_error", null, "codex_generation_failed"));
          return;
        }
        if (!usage) {
          finish(reject, new ApiError(502, "Codex completed without token usage data.", "server_error", null, "invalid_codex_response"));
          return;
        }
        finish(resolve, { text: finalText, usage, threadId });
      });

      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    });
  } finally {
    try {
      if (schemaDir) await fs.rm(schemaDir, { recursive: true, force: true });
    } finally {
      release();
    }
  }
}

function createOutputItem(messageId, text, status = "completed") {
  return {
    id: messageId,
    type: "message",
    status,
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
  };
}

function responseObject({ id, messageId, createdAt, model, text, usage, body, status = "completed" }) {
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
    model,
    output: status === "completed" ? [createOutputItem(messageId, text)] : [],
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

function pruneResponseStore() {
  const cutoff = Date.now() - settings.responseStoreTtlMs;
  for (const [id, entry] of responseStore) {
    if (entry.storedAt < cutoff) responseStore.delete(id);
  }
  while (responseStore.size > settings.responseStoreLimit) {
    responseStore.delete(responseStore.keys().next().value);
  }
}

function getStoredResponse(id) {
  pruneResponseStore();
  return responseStore.get(id) || null;
}

function storeResponse(id, response, context, images = []) {
  if (settings.responseStoreLimit === 0) return;
  responseStore.set(id, { response, context, images: [...images], storedAt: Date.now() });
  pruneResponseStore();
}

function startResponsesStream(res, requestId, state) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-request-id": requestId,
  });
  const send = (event) => {
    if (!res.destroyed && !res.writableEnded) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
  };
  let sequence = 0;
  const next = (event) => send({ ...event, sequence_number: sequence++ });
  next({ type: "response.created", response: state.createdResponse });
  next({ type: "response.in_progress", response: { ...state.createdResponse, status: "in_progress" } });
  next({ type: "response.output_item.added", output_index: 0, item: createOutputItem(state.messageId, "", "in_progress") });
  next({ type: "response.content_part.added", item_id: state.messageId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [], logprobs: [] } });
  return {
    text(text) {
      next({ type: "response.output_text.delta", item_id: state.messageId, output_index: 0, content_index: 0, delta: text, logprobs: [] });
    },
    complete(response, text) {
      next({ type: "response.output_text.done", item_id: state.messageId, output_index: 0, content_index: 0, text, logprobs: [] });
      next({ type: "response.content_part.done", item_id: state.messageId, output_index: 0, content_index: 0, part: createOutputItem(state.messageId, text).content[0] });
      next({ type: "response.output_item.done", output_index: 0, item: createOutputItem(state.messageId, text) });
      next({ type: "response.completed", response });
      res.end();
    },
    error(error) {
      next({ type: "error", code: error.code || "server_error", message: error.message, param: error.param ?? null });
      res.end();
    },
  };
}

function writeChatChunk(res, chunk) {
  if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
}

function startChatStream(res, requestId, state) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-store",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "x-request-id": requestId,
  });
  const base = {
    id: state.id,
    object: "chat.completion.chunk",
    created: state.createdAt,
    model: state.model,
    service_tier: "default",
    system_fingerprint: null,
  };
  writeChatChunk(res, {
    ...base,
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, logprobs: null, finish_reason: null }],
    usage: null,
  });
  return {
    text(text) {
      writeChatChunk(res, {
        ...base,
        choices: [{ index: 0, delta: { content: text }, logprobs: null, finish_reason: null }],
        usage: null,
      });
    },
    complete(usage, includeUsage) {
      writeChatChunk(res, {
        ...base,
        choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: "stop" }],
        usage: null,
      });
      if (includeUsage) {
        writeChatChunk(res, { ...base, choices: [], usage: chatUsage(usage) });
      }
      if (!res.destroyed && !res.writableEnded) res.end("data: [DONE]\n\n");
    },
    error(error) {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(errorBody(error))}\n\n`);
        res.end("data: [DONE]\n\n");
      }
    },
  };
}

async function handleResponses(req, res, requestId, signal) {
  const body = await readJson(req);
  requireBoolean(body.stream, "stream");
  requireBoolean(body.store, "store");
  requireBoolean(body.background, "background");
  validateCommonSampling(body);
  rejectIfPresent(body, ["conversation", "prompt"]);
  if (Array.isArray(body.include) && body.include.length > 0) rejectIfPresent(body, ["include"]);
  if (body.include !== undefined && !Array.isArray(body.include)) {
    throw new ApiError(400, "'include' must be an array.", "invalid_request_error", "include", "invalid_type");
  }
  if (body.background === true) rejectIfPresent(body, ["background"]);
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 0)) rejectIfPresent(body, ["tools"]);
  if (body.tool_choice && !["auto", "none"].includes(body.tool_choice)) rejectIfPresent(body, ["tool_choice"]);
  if (body.service_tier !== undefined && ![null, "default", "auto"].includes(body.service_tier)) {
    throw new ApiError(400, "Only the default service tier is supported.", "invalid_request_error", "service_tier", "unsupported_value");
  }
  if (body.truncation !== undefined && body.truncation !== "disabled") {
    throw new ApiError(400, "Only truncation='disabled' is supported.", "invalid_request_error", "truncation", "unsupported_value");
  }
  if (body.reasoning?.summary !== undefined && body.reasoning.summary !== null) {
    throw new ApiError(400, "Reasoning summaries are not exposed by this gateway.", "invalid_request_error", "reasoning.summary", "unsupported_parameter");
  }

  const model = validateModel(body.model);
  const normalizedInput = normalizeResponseInput(body.input);
  const messages = normalizedInput.messages;
  const instructions = normalizeInstructions(body.instructions);
  const outputFormat = extractOutputFormat(body, "responses");
  const reasoningEffort = normalizeEffort(body.reasoning?.effort);
  const verbosity = normalizeVerbosity(body.text?.verbosity, "text.verbosity");
  const tokenInstruction = tokenLimitInstruction(body.max_output_tokens, "max_output_tokens");
  let previousContext = "";
  let previousImages = [];
  if (body.previous_response_id) {
    if (typeof body.previous_response_id !== "string") {
      throw new ApiError(400, "'previous_response_id' must be a string.", "invalid_request_error", "previous_response_id", "invalid_type");
    }
    const previous = getStoredResponse(body.previous_response_id);
    if (!previous) {
      throw new ApiError(404, `No response found with id '${body.previous_response_id}'.`, "invalid_request_error", "previous_response_id", "not_found");
    }
    previousContext = previous.context;
    previousImages = previous.images || [];
  }
  const images = [...previousImages, ...normalizedInput.images];
  await validateLocalImages(images);
  const prompt = buildPrompt({
    instructions,
    messages,
    formatInstruction: outputFormat.instruction,
    tokenInstruction,
    previousContext,
  });

  const id = makeId("resp_");
  const messageId = makeId("msg_");
  const createdAt = nowSeconds();
  const createdResponse = responseObject({ id, messageId, createdAt, model, text: "", usage: null, body, status: "in_progress" });
  let stream = null;
  let streamedText = false;
  if (body.stream === true) {
    stream = startResponsesStream(res, requestId, { createdResponse, messageId });
  }

  try {
    const result = await executeCodex({
      prompt,
      model,
      reasoningEffort,
      verbosity,
      schema: outputFormat.schema,
      images,
      signal,
      onText: stream ? (text) => { streamedText = true; stream.text(text); } : null,
    });
    const response = responseObject({ id, messageId, createdAt, model, text: result.text, usage: result.usage, body });
    const context = `${previousContext ? `${previousContext}\n\n` : ""}${transcript(messages)}\n\n[assistant]\n${result.text}`;
    if (body.store !== false) storeResponse(id, response, context, images);
    if (stream) {
      if (!streamedText && result.text) stream.text(result.text);
      stream.complete(response, result.text);
    } else {
      sendJson(res, 200, response, requestId);
    }
  } catch (error) {
    if (stream) stream.error(error instanceof ApiError ? error : new ApiError(500, "Internal error.", "server_error"));
    else throw error;
  }
}

async function handleChatCompletions(req, res, requestId, signal) {
  const body = await readJson(req);
  requireBoolean(body.stream, "stream");
  validateCommonSampling(body);
  if (body.n !== undefined && body.n !== 1) {
    throw new ApiError(400, "Only n=1 is supported.", "invalid_request_error", "n", "unsupported_value");
  }
  rejectIfPresent(body, ["stop", "audio", "prediction", "web_search_options"]);
  if (body.modalities !== undefined
      && (!Array.isArray(body.modalities) || body.modalities.length !== 1 || body.modalities[0] !== "text")) {
    throw new ApiError(400, "Only text output modality is supported.", "invalid_request_error", "modalities", "unsupported_value");
  }
  if (body.stream_options?.include_usage !== undefined) {
    requireBoolean(body.stream_options.include_usage, "stream_options.include_usage");
  }
  if (body.logprobs === true || body.top_logprobs !== undefined) rejectIfPresent(body, ["logprobs"], () => true);
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 0)) rejectIfPresent(body, ["tools"]);
  if (body.tool_choice && !["auto", "none"].includes(body.tool_choice)) rejectIfPresent(body, ["tool_choice"]);
  if (body.service_tier !== undefined && ![null, "default", "auto"].includes(body.service_tier)) {
    throw new ApiError(400, "Only the default service tier is supported.", "invalid_request_error", "service_tier", "unsupported_value");
  }

  const model = validateModel(body.model);
  const normalizedInput = normalizeChatMessages(body.messages);
  const messages = normalizedInput.messages;
  await validateLocalImages(normalizedInput.images);
  const outputFormat = extractOutputFormat(body, "chat");
  const reasoningEffort = normalizeEffort(body.reasoning_effort);
  const verbosity = normalizeVerbosity(body.verbosity, "verbosity");
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  const tokenInstruction = tokenLimitInstruction(maxTokens, body.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens");
  const prompt = buildPrompt({
    instructions: "",
    messages,
    formatInstruction: outputFormat.instruction,
    tokenInstruction,
    previousContext: "",
  });

  const id = makeId("chatcmpl-");
  const createdAt = nowSeconds();
  let stream = null;
  let streamedText = false;
  if (body.stream === true) {
    stream = startChatStream(res, requestId, { id, createdAt, model });
  }

  try {
    const result = await executeCodex({
      prompt,
      model,
      reasoningEffort,
      verbosity,
      schema: outputFormat.schema,
      images: normalizedInput.images,
      signal,
      onText: stream ? (text) => { streamedText = true; stream.text(text); } : null,
    });
    if (stream) {
      if (!streamedText && result.text) stream.text(result.text);
      stream.complete(result.usage, body.stream_options?.include_usage === true);
      return;
    }
    sendJson(res, 200, {
      id,
      object: "chat.completion",
      created: createdAt,
      model,
      choices: [{
        index: 0,
        message: { role: "assistant", content: result.text, refusal: null, annotations: [] },
        logprobs: null,
        finish_reason: "stop",
      }],
      usage: chatUsage(result.usage),
      service_tier: "default",
      system_fingerprint: null,
    }, requestId);
  } catch (error) {
    if (stream) stream.error(error instanceof ApiError ? error : new ApiError(500, "Internal error.", "server_error"));
    else throw error;
  }
}

let modelCatalogPromise = null;

function fallbackModels() {
  return [settings.defaultModel];
}

function loadModels() {
  if (process.env.CODEX_API_MODELS) {
    return Promise.resolve([...new Set(process.env.CODEX_API_MODELS.split(",").map((value) => value.trim()).filter(Boolean))]);
  }
  if (modelCatalogPromise) return modelCatalogPromise;
  modelCatalogPromise = new Promise((resolve) => {
    const child = spawn(settings.codexBin, ["debug", "models"], { env: process.env, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 10000);
    child.stdout.on("data", (chunk) => {
      if (output.length < 16 * 1024 * 1024) output += chunk.toString("utf8");
    });
    child.on("error", () => resolve(fallbackModels()));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve(fallbackModels());
      try {
        const parsed = JSON.parse(output);
        const models = parsed.models
          .filter((model) => model.visibility === "list" && model.supported_in_api !== false)
          .map((model) => model.slug)
          .filter(Boolean);
        resolve([...new Set(models.length ? models : fallbackModels())]);
      } catch {
        resolve(fallbackModels());
      }
    });
  });
  return modelCatalogPromise;
}

function modelObject(id) {
  return { id, object: "model", created: 0, owned_by: "openai" };
}

async function route(req, res, requestId, signal) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname.replace(/\/$/, "") || "/";

  if (req.method === "GET" && pathname === "/healthz") {
    sendJson(res, 200, { status: "ok" }, requestId);
    return;
  }
  authenticate(req);
  if (req.method === "GET" && pathname === "/v1/models") {
    const models = await loadModels();
    sendJson(res, 200, { object: "list", data: models.map(modelObject) }, requestId);
    return;
  }
  if (req.method === "GET" && pathname.startsWith("/v1/models/")) {
    const id = decodeURIComponent(pathname.slice("/v1/models/".length));
    const models = await loadModels();
    if (!models.includes(id) && id !== "codex") {
      throw new ApiError(404, `The model '${id}' does not exist or you do not have access to it.`, "invalid_request_error", "model", "model_not_found");
    }
    sendJson(res, 200, modelObject(id === "codex" ? settings.defaultModel : id), requestId);
    return;
  }
  if (req.method === "POST" && pathname === "/v1/responses") {
    await handleResponses(req, res, requestId, signal);
    return;
  }
  if (req.method === "GET" && pathname.startsWith("/v1/responses/")) {
    const id = decodeURIComponent(pathname.slice("/v1/responses/".length));
    const entry = getStoredResponse(id);
    if (!entry) throw new ApiError(404, `No response found with id '${id}'.`, "invalid_request_error", null, "not_found");
    sendJson(res, 200, entry.response, requestId);
    return;
  }
  if (req.method === "DELETE" && pathname.startsWith("/v1/responses/")) {
    const id = decodeURIComponent(pathname.slice("/v1/responses/".length));
    if (!responseStore.delete(id)) throw new ApiError(404, `No response found with id '${id}'.`, "invalid_request_error", null, "not_found");
    sendJson(res, 200, { id, object: "response.deleted", deleted: true }, requestId);
    return;
  }
  if (req.method === "POST" && pathname === "/v1/chat/completions") {
    await handleChatCompletions(req, res, requestId, signal);
    return;
  }
  throw new ApiError(404, `Invalid URL (${req.method} ${pathname})`, "invalid_request_error", null, "invalid_url");
}

const server = http.createServer((req, res) => {
  const requestId = makeId("req_");
  const startedAt = Date.now();
  const controller = new AbortController();
  req.on("aborted", () => controller.abort());
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  res.on("finish", () => {
    process.stderr.write(`${requestId} ${req.method} ${req.url} ${res.statusCode} ${Date.now() - startedAt}ms\n`);
  });
  route(req, res, requestId, controller.signal).catch((error) => {
    if (!(error instanceof ApiError)) {
      process.stderr.write(`${requestId} internal_error ${error.stack || error.message}\n`);
    }
    sendError(res, error, requestId);
  });
});

server.requestTimeout = settings.requestTimeoutMs + 5000;
server.headersTimeout = 60000;
server.keepAliveTimeout = 5000;

server.listen(settings.port, settings.host, () => {
  process.stderr.write(`codex-api listening on http://${settings.host}:${settings.port}\n`);
  process.stderr.write(`codex-api default model: ${settings.defaultModel}\n`);
  if (!settings.apiKey) {
    process.stderr.write("codex-api WARNING: HTTP authentication is deliberately disabled\n");
  }
  loadModels().catch(() => {});
});

function shutdown(signal) {
  process.stderr.write(`codex-api received ${signal}; shutting down\n`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
