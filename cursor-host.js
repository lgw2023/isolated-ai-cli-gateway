#!/usr/bin/env node

"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");

class HostError extends Error {
  constructor(message, status = 502, code = "cursor_host_error") {
    super(message);
    this.name = "HostError";
    this.status = status;
    this.code = code;
  }
}

function envInteger(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function setting(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function hostSettings() {
  return {
    binary: setting("CURSOR_BIN", `${os.homedir()}/.local/bin/agent`),
    host: setting("CURSOR_HOST_BIND", "127.0.0.1"),
    port: envInteger("CURSOR_HOST_PORT", 4100, 1, 65535),
    token: process.env.CURSOR_HOST_TOKEN || "",
    workdir: setting("CURSOR_HOST_WORKDIR", "/tmp/cursor-qa-work"),
    defaultModel: setting("CURSOR_QA_MODEL", "auto"),
    defaultMode: setting("CURSOR_QA_MODE", "ask"),
    timeoutMs: envInteger("CURSOR_QA_REQUEST_TIMEOUT_MS", 900000, 1000, 3600000),
    maxBodyBytes: envInteger("CURSOR_HOST_MAX_BODY_BYTES", 1048576, 1024, 104857600),
    maxOutputBytes: envInteger("CURSOR_HOST_MAX_OUTPUT_BYTES", 16777216, 1024, 134217728),
    maxConcurrency: envInteger("CURSOR_HOST_MAX_CONCURRENCY", 2, 1, 16),
    maxQueue: envInteger("CURSOR_HOST_MAX_QUEUE", 32, 0, 1024),
  };
}

function integer(value) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function validateModel(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 240 || /[\0-\x1f\x7f]/.test(value)) {
    throw new HostError("model must be a non-empty Cursor model id", 400, "invalid_model");
  }
  return value;
}

function validateMode(value) {
  if (!new Set(["ask", "plan"]).has(value)) {
    throw new HostError("mode must be 'ask' or 'plan'", 400, "invalid_mode");
  }
  return value;
}

function buildAgentArgs(options, settings = hostSettings()) {
  const model = validateModel(options.model || settings.defaultModel);
  const mode = validateMode(options.mode || settings.defaultMode);
  return [
    "--print",
    "--output-format", "json",
    "--mode", mode,
    "--sandbox", "enabled",
    "--trust",
    "--workspace", settings.workdir,
    "--model", model,
  ];
}

function buildPrompt(options) {
  const sections = [];
  if (options.system) {
    sections.push(`<system_instructions>\n${String(options.system)}\n</system_instructions>`);
  }
  if (options.format) {
    sections.push(
      "<output_format>\nReturn only JSON matching this schema:\n" +
      `${JSON.stringify(options.format.schema || options.format)}\n</output_format>`,
    );
  }
  sections.push(`<user_request>\n${String(options.prompt || "")}\n</user_request>`);
  return sections.join("\n\n");
}

function parseModelList(output) {
  const models = [];
  for (const line of String(output || "").split(/\r?\n/)) {
    const match = line.match(/^([^\s]+)\s+-\s+.+$/);
    if (match) models.push(match[1]);
  }
  return [...new Set(models)];
}

function parseAgentResult(output, requestedModel) {
  let data;
  try {
    data = JSON.parse(String(output || "").trim());
  } catch {
    throw new HostError("Cursor CLI did not return valid JSON", 502, "invalid_cursor_response");
  }
  if (data?.type !== "result" || data?.subtype !== "success" || data?.is_error === true || typeof data?.result !== "string") {
    throw new HostError("Cursor CLI returned an unsuccessful result", 502, "cursor_unsuccessful_result");
  }
  return {
    text: data.result,
    model: requestedModel,
    session_id: typeof data.session_id === "string" ? data.session_id : null,
    request_id: typeof data.request_id === "string" ? data.request_id : null,
    duration_ms: integer(data.duration_ms),
    duration_api_ms: integer(data.duration_api_ms),
  };
}

function childEnvironment(source = process.env) {
  const names = [
    "HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "USER", "LOGNAME",
    "TERM", "COLORTERM", "NO_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
    "CURSOR_API_ENDPOINT", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  ];
  const result = {};
  for (const name of names) if (source[name]) result[name] = source[name];
  result.CI = "1";
  result.NO_COLOR = "1";
  return result;
}

function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let timedOut = false;
    let outputExceeded = false;
    let settled = false;

    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 3000).unref();
    };
    const onAbort = () => stop();
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);

    const append = (current, chunk) => {
      const combined = Buffer.concat([current, chunk]);
      if (combined.length > options.maxOutputBytes) {
        outputExceeded = true;
        stop();
        return combined.subarray(0, options.maxOutputBytes);
      }
      return combined;
    };
    child.stdout.on("data", (chunk) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = append(stderr, chunk); });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      reject(new HostError(`Cannot start Cursor CLI: ${error.message}`, 502, "cursor_start_failed"));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      if (settled) return;
      settled = true;
      if (timedOut) {
        reject(new HostError("Cursor CLI request timed out", 504, "cursor_timeout"));
        return;
      }
      if (options.signal?.aborted) {
        reject(new HostError("Cursor CLI request was cancelled", 499, "request_cancelled"));
        return;
      }
      if (outputExceeded) {
        reject(new HostError("Cursor CLI output exceeded the configured limit", 502, "cursor_output_too_large"));
        return;
      }
      if (code !== 0) {
        const detail = stderr.toString("utf8").trim().slice(0, 2000);
        reject(new HostError(
          `Cursor CLI exited with ${signal || `code ${code}`}${detail ? `: ${detail}` : ""}`,
          502,
          "cursor_cli_failed",
        ));
        return;
      }
      resolve({ stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input || "");
  });
}

async function runAgent(options, settings = hostSettings()) {
  const model = validateModel(options.model || settings.defaultModel);
  const result = await runProcess(settings.binary, buildAgentArgs({ ...options, model }, settings), {
    cwd: settings.workdir,
    env: childEnvironment(),
    input: buildPrompt(options),
    signal: options.signal,
    timeoutMs: settings.timeoutMs,
    maxOutputBytes: settings.maxOutputBytes,
  });
  return parseAgentResult(result.stdout, model);
}

async function listModels(settings = hostSettings(), signal) {
  const result = await runProcess(settings.binary, ["models"], {
    cwd: settings.workdir,
    env: childEnvironment(),
    input: "",
    signal,
    timeoutMs: Math.min(settings.timeoutMs, 60000),
    maxOutputBytes: settings.maxOutputBytes,
  });
  const models = parseModelList(result.stdout);
  if (models.length === 0) throw new HostError("Cursor CLI returned no models", 502, "empty_model_list");
  return models;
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
      return Promise.reject(new HostError("Cursor host queue is full", 429, "queue_full"));
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, abort: null };
      entry.abort = () => {
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
        reject(new HostError("Request was cancelled", 499, "request_cancelled"));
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

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let exceeded = false;
    req.on("data", (chunk) => {
      if (exceeded) return;
      size += chunk.length;
      if (size > limit) {
        exceeded = true;
        reject(new HostError("Request body is too large", 413, "body_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (exceeded) return;
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
        resolve(data);
      } catch {
        reject(new HostError("Request body must be a JSON object", 400, "invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function authenticated(req, token) {
  const value = req.headers.authorization || "";
  const provided = value.startsWith("Bearer ") ? value.slice(7) : "";
  const expectedBuffer = Buffer.from(token);
  const actualBuffer = Buffer.from(provided);
  return expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(`${JSON.stringify(body)}\n`);
}

function cliVersion(binary) {
  const result = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 10000, env: childEnvironment() });
  if (result.status !== 0) throw new Error(`Cannot execute Cursor CLI at ${binary}`);
  return String(result.stdout || "").trim();
}

function createServer(settings = hostSettings()) {
  if (!settings.token) throw new Error("CURSOR_HOST_TOKEN is required");
  validateMode(settings.defaultMode);
  const version = cliVersion(settings.binary);
  const semaphore = new Semaphore(settings.maxConcurrency, settings.maxQueue);

  return http.createServer((req, res) => {
    const controller = new AbortController();
    req.on("aborted", () => controller.abort());
    (async () => {
      if (!authenticated(req, settings.token)) {
        sendJson(res, 401, { error: { message: "Invalid bearer token", code: "invalid_token" } });
        return;
      }
      const url = new URL(req.url, "http://localhost");
      if (req.method === "GET" && url.pathname === "/healthz") {
        sendJson(res, 200, { status: "ok", backend: "cursor-cli", version, model: settings.defaultModel });
        return;
      }
      if (req.method === "GET" && url.pathname === "/models") {
        sendJson(res, 200, { models: await listModels(settings, controller.signal) });
        return;
      }
      if (req.method === "POST" && url.pathname === "/run") {
        const body = await readJson(req, settings.maxBodyBytes);
        if (typeof body.prompt !== "string" || body.prompt.length === 0) {
          throw new HostError("prompt must be a non-empty string", 400, "invalid_prompt");
        }
        const release = await semaphore.acquire(controller.signal);
        try {
          sendJson(res, 200, await runAgent({ ...body, signal: controller.signal }, settings));
        } finally {
          release();
        }
        return;
      }
      throw new HostError(`No route for ${req.method} ${url.pathname}`, 404, "not_found");
    })().catch((error) => {
      sendJson(res, error.status || 500, {
        error: { message: error.message || "Internal server error", code: error.code || "internal_error" },
      });
    });
  });
}

function startServer(settings = hostSettings()) {
  const server = createServer(settings);
  server.requestTimeout = settings.timeoutMs + 5000;
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 5000;
  server.listen(settings.port, settings.host, () => {
    process.stdout.write(
      `cursor-host listening on http://${settings.host}:${settings.port}; ` +
      `model=${settings.defaultModel}; mode=${settings.defaultMode}; workspace=${settings.workdir}\n`,
    );
  });
  const shutdown = (signal) => {
    process.stderr.write(`received ${signal}, shutting down\n`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  return server;
}

if (require.main === module) startServer();

module.exports = {
  HostError,
  buildAgentArgs,
  buildPrompt,
  childEnvironment,
  createServer,
  hostSettings,
  integer,
  listModels,
  parseAgentResult,
  parseModelList,
  runAgent,
  runProcess,
  startServer,
  validateMode,
  validateModel,
};
