#!/usr/bin/env node

"use strict";

class CursorError extends Error {
  constructor(message, status = 502, code = "cursor_error", details = null) {
    super(message);
    this.name = "CursorError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function integer(value) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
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

function backendSettings() {
  return {
    baseUrl: setting("CURSOR_BASE_URL", "http://host.docker.internal:4100").replace(/\/+$/, ""),
    token: process.env.CURSOR_HOST_TOKEN || "",
    defaultModel: setting("CURSOR_QA_MODEL", "auto"),
    defaultMode: setting("CURSOR_QA_MODE", "ask"),
    timeoutMs: envInteger("CURSOR_QA_REQUEST_TIMEOUT_MS", 900000, 1000, 3600000),
  };
}

function validateModel(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 240 || /[\0-\x1f\x7f]/.test(value)) {
    throw new CursorError("model must be a non-empty Cursor model id", 400, "invalid_model");
  }
  return value;
}

function validateMode(value) {
  if (!new Set(["ask", "plan"]).has(value)) {
    throw new CursorError("mode must be 'ask' or 'plan'", 400, "invalid_mode");
  }
  return value;
}

function linkedSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) abort();
    else externalSignal.addEventListener("abort", abort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("timeout"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    close() {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", abort);
    },
  };
}

async function requestCursor(pathname, options = {}) {
  const settings = options.settings || backendSettings();
  const headers = { accept: "application/json", ...(options.headers || {}) };
  if (settings.token) headers.authorization = `Bearer ${settings.token}`;
  let body;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const linked = linkedSignal(options.signal, options.timeoutMs || settings.timeoutMs);
  let response;
  try {
    response = await fetch(`${settings.baseUrl}${pathname}`, {
      method: options.method || "GET",
      headers,
      body,
      signal: linked.signal,
    });
  } catch (error) {
    if (linked.timedOut()) throw new CursorError("Cursor request timed out", 504, "cursor_timeout");
    if (options.signal?.aborted) throw new CursorError("Request was cancelled", 499, "request_cancelled");
    throw new CursorError(
      `Cannot reach Cursor host at ${settings.baseUrl}: ${error.message}`,
      502,
      "cursor_unreachable",
    );
  } finally {
    linked.close();
  }

  const raw = await response.text();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
  }
  if (!response.ok) {
    const detail = typeof data === "string"
      ? data.slice(0, 1000)
      : data?.error?.message || data?.message || JSON.stringify(data || {}).slice(0, 1000);
    throw new CursorError(
      `Cursor host returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      response.status >= 500 ? 502 : response.status,
      data?.error?.code || "cursor_http_error",
      data,
    );
  }
  return data;
}

function unknownUsage() {
  return {
    inputTokens: 0,
    uncachedInputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    visibleOutputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    available: false,
  };
}

async function runCursor(options) {
  const settings = options.settings || backendSettings();
  if (Array.isArray(options.images) && options.images.length > 0) {
    throw new CursorError(
      "Cursor QA currently accepts text only; host-local file and image inputs are not enabled",
      400,
      "unsupported_file_input",
    );
  }
  if (options.variant) {
    throw new CursorError(
      "reasoning_effort/variant is not mapped implicitly; select an exact Cursor model id instead",
      400,
      "unsupported_reasoning_effort",
    );
  }
  const model = validateModel(options.model || settings.defaultModel);
  const mode = validateMode(options.mode || settings.defaultMode);
  const result = await requestCursor("/run", {
    method: "POST",
    body: {
      prompt: String(options.prompt || ""),
      model,
      mode,
      system: options.system ? String(options.system) : undefined,
      format: options.format || undefined,
    },
    settings,
    signal: options.signal,
  });
  if (!result || typeof result.text !== "string") {
    throw new CursorError("Cursor host returned an invalid result", 502, "invalid_cursor_response");
  }
  return {
    text: result.text,
    usage: unknownUsage(),
    usageAvailable: false,
    sessionId: result.session_id || null,
    messageId: result.request_id || null,
    finish: "stop",
    model: result.model || model,
    deleteWarning: "Cursor CLI does not expose an ephemeral/delete-session flag; the native CLI may retain chat metadata.",
    durationMs: integer(result.duration_ms),
    durationApiMs: integer(result.duration_api_ms),
    raw: result,
  };
}

async function listModels(settings = backendSettings(), signal) {
  const result = await requestCursor("/models", { settings, signal, timeoutMs: 60000 });
  if (!Array.isArray(result?.models)) throw new CursorError("Cursor host returned an invalid model list", 502, "invalid_model_list");
  return result.models.map(validateModel);
}

async function health(settings = backendSettings(), signal) {
  const result = await requestCursor("/healthz", { settings, signal, timeoutMs: 10000 });
  return { version: result?.version || null };
}

module.exports = {
  backendName: "cursor",
  CursorError,
  backendSettings,
  health,
  integer,
  listModels,
  requestCursor,
  runCursor,
  unknownUsage,
  validateMode,
  validateModel,
};
