#!/usr/bin/env node

"use strict";

const path = require("node:path");
const { pathToFileURL, fileURLToPath } = require("node:url");

class OpenCodeError extends Error {
  constructor(message, status = 502, code = "opencode_error", details = null) {
    super(message);
    this.name = "OpenCodeError";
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
    baseUrl: setting("OPENCODE_BASE_URL", "http://host.docker.internal:4096").replace(/\/+$/, ""),
    username: setting("OPENCODE_SERVER_USERNAME", "opencode"),
    password: process.env.OPENCODE_SERVER_PASSWORD || "",
    defaultModel: setting("OPENCODE_QA_MODEL", "opencode-go/qwen3.7-plus"),
    defaultAgent: setting("OPENCODE_QA_AGENT", "chat-sampler"),
    timeoutMs: envInteger("OPENCODE_QA_REQUEST_TIMEOUT_MS", 900000, 1000, 3600000),
    disableTools: process.env.OPENCODE_QA_DISABLE_TOOLS !== "0",
  };
}

function parseModel(model) {
  if (typeof model !== "string" || model.length === 0) {
    throw new OpenCodeError("model must be a non-empty provider/model string", 400, "invalid_model");
  }
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new OpenCodeError(`OpenCode model must use provider/model form: ${model}`, 400, "invalid_model");
  }
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) };
}

function basicAuthorization(settings) {
  if (!settings.password) return null;
  return `Basic ${Buffer.from(`${settings.username}:${settings.password}`, "utf8").toString("base64")}`;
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

async function requestOpenCode(pathname, options = {}) {
  const settings = options.settings || backendSettings();
  const headers = { accept: "application/json", ...(options.headers || {}) };
  const authorization = basicAuthorization(settings);
  if (authorization) headers.authorization = authorization;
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
    if (linked.timedOut()) {
      throw new OpenCodeError("OpenCode request timed out", 504, "opencode_timeout");
    }
    if (options.signal?.aborted) {
      throw new OpenCodeError("Request was cancelled", 499, "request_cancelled");
    }
    throw new OpenCodeError(
      `Cannot reach OpenCode at ${settings.baseUrl}: ${error.message}`,
      502,
      "opencode_unreachable",
    );
  } finally {
    linked.close();
  }

  if (response.status === 204) return null;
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
      : data?.data?.message || data?.message || JSON.stringify(data || {}).slice(0, 1000);
    throw new OpenCodeError(
      `OpenCode returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      response.status >= 500 ? 502 : response.status,
      "opencode_http_error",
      data,
    );
  }
  return data;
}

const disabledTools = Object.freeze({
  invalid: false,
  question: false,
  bash: false,
  read: false,
  glob: false,
  grep: false,
  edit: false,
  write: false,
  task: false,
  webfetch: false,
  todowrite: false,
  websearch: false,
  skill: false,
  apply_patch: false,
});

const disabledToolCatalog = new Map();

async function toolsDisabledFor(settings, signal) {
  const cacheKey = `${settings.baseUrl}|${settings.username}`;
  if (!disabledToolCatalog.has(cacheKey)) {
    disabledToolCatalog.set(cacheKey, requestOpenCode("/experimental/tool/ids", { settings, signal })
      .then((ids) => {
        const result = { ...disabledTools };
        if (Array.isArray(ids)) {
          for (const id of ids) if (typeof id === "string" && id) result[id] = false;
        }
        return Object.freeze(result);
      })
      .catch(() => disabledTools));
  }
  return disabledToolCatalog.get(cacheKey);
}

const mimeByExtension = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
});

function localFilePart(reference, param = "image") {
  let value = reference;
  if (reference && typeof reference === "object" && !Array.isArray(reference)) {
    value = reference.url || reference.file_url || reference.path;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new OpenCodeError(`${param} must be an absolute host path or file:// URL`, 400, "invalid_file");
  }

  let hostPath;
  if (value.startsWith("file:")) {
    try {
      hostPath = fileURLToPath(value);
    } catch {
      throw new OpenCodeError(`${param} contains an invalid file URL`, 400, "invalid_file");
    }
  } else {
    hostPath = value;
  }
  if (!path.isAbsolute(hostPath)) {
    throw new OpenCodeError(`${param} must be an absolute host path`, 400, "invalid_file");
  }
  const mime = mimeByExtension[path.extname(hostPath).toLowerCase()] || "application/octet-stream";
  return {
    type: "file",
    mime,
    filename: path.basename(hostPath),
    url: pathToFileURL(hostPath).href,
  };
}

function usageFromOpenCode(info = {}) {
  const raw = info.tokens || {};
  const uncachedInputTokens = integer(raw.input);
  const cachedTokens = integer(raw.cache?.read);
  const cacheWriteTokens = integer(raw.cache?.write);
  const reasoningTokens = integer(raw.reasoning);
  const visibleOutputTokens = integer(raw.output);
  const inputTokens = uncachedInputTokens + cachedTokens + cacheWriteTokens;
  const outputTokens = visibleOutputTokens + reasoningTokens;
  const computedTotal = inputTokens + outputTokens;
  return {
    inputTokens,
    uncachedInputTokens,
    cachedTokens,
    cacheWriteTokens,
    outputTokens,
    visibleOutputTokens,
    reasoningTokens,
    totalTokens: integer(raw.total) || computedTotal,
  };
}

function responseText(response) {
  if (!response || !Array.isArray(response.parts)) return "";
  return response.parts
    .filter((part) => part?.type === "text" && part.ignored !== true && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function terminalEvidence(response) {
  const parts = Array.isArray(response?.parts) ? response.parts : [];
  const stepFinishReasons = [...new Set(parts
    .filter((part) => part?.type === "step-finish")
    .map((part) => part?.reason ?? null))];
  const errorParts = parts.filter((part) => part?.type === "error");
  const errorCodes = [...new Set(errorParts
    .map((part) => part?.error?.name || part?.error?.code || part?.name || part?.code || null)
    .filter((value) => typeof value === "string" && value))];
  return {
    info_finish: response?.info?.finish ?? null,
    step_finish_reasons: stepFinishReasons,
    explicit_error_present: Boolean(response?.info?.error) || errorParts.length > 0,
    error_part_count: errorParts.length,
    error_codes: errorCodes,
  };
}

function explicitTerminalFailure(response) {
  const evidence = terminalEvidence(response);
  if (!evidence.explicit_error_present) return null;
  const signal = JSON.stringify({
    infoError: response?.info?.error ?? null,
    errorParts: (response?.parts || [])
      .filter((part) => part?.type === "error")
      .map((part) => part?.error ?? part),
  }).toLowerCase();
  if (signal.includes("timeout") || signal.includes("timed out")) {
    return new OpenCodeError(
      "OpenCode generation timed out.",
      504,
      "opencode_generation_timeout",
      evidence,
    );
  }
  return new OpenCodeError(
    "OpenCode generation ended with an explicit backend error.",
    502,
    "opencode_generation_error",
    evidence,
  );
}

async function runOpenCode(options) {
  const settings = options.settings || backendSettings();
  const model = parseModel(options.model || settings.defaultModel);
  const title = String(options.title || "opencode-qa request").slice(0, 160);
  const session = await requestOpenCode("/session", {
    method: "POST",
    body: { title },
    settings,
    signal: options.signal,
  });
  if (!session?.id) {
    throw new OpenCodeError("OpenCode created a session without an id", 502, "invalid_opencode_response");
  }

  let response;
  let deleteError = null;
  try {
    const parts = [{ type: "text", text: String(options.prompt || "") }];
    for (const image of options.images || []) parts.push(localFilePart(image, "image"));
    const message = {
      model,
      agent: options.agent || settings.defaultAgent,
      parts,
    };
    if (options.system) message.system = String(options.system);
    if (options.variant) message.variant = String(options.variant);
    if (options.format) message.format = options.format;
    if (options.disableTools ?? settings.disableTools) {
      message.tools = { ...(await toolsDisabledFor(settings, options.signal)) };
    }
    response = await requestOpenCode(`/session/${encodeURIComponent(session.id)}/message`, {
      method: "POST",
      body: message,
      settings,
      signal: options.signal,
    });
  } finally {
    if (!options.keepSession) {
      try {
        await requestOpenCode(`/session/${encodeURIComponent(session.id)}`, {
          method: "DELETE",
          settings,
        });
      } catch (error) {
        deleteError = error;
      }
    }
  }

  if (!response?.info || !Array.isArray(response.parts)) {
    throw new OpenCodeError("OpenCode returned an invalid message response", 502, "invalid_opencode_response");
  }
  const terminalFailure = explicitTerminalFailure(response);
  if (terminalFailure) throw terminalFailure;
  return {
    text: responseText(response),
    usage: usageFromOpenCode(response.info),
    sessionId: session.id,
    messageId: response.info.id || null,
    finish: response.info.finish ?? null,
    terminalEvidence: terminalEvidence(response),
    model: `${response.info.providerID || model.providerID}/${response.info.modelID || model.modelID}`,
    deleteWarning: deleteError ? deleteError.message : null,
    raw: response,
  };
}

async function listModels(settings = backendSettings()) {
  const result = await requestOpenCode("/config/providers", { settings });
  const models = [];
  for (const provider of result?.providers || []) {
    const providerID = provider?.id;
    if (!providerID || !provider.models || typeof provider.models !== "object") continue;
    for (const modelID of Object.keys(provider.models)) models.push(`${providerID}/${modelID}`);
  }
  return [...new Set(models)].sort();
}

async function health(settings = backendSettings(), signal) {
  const result = await requestOpenCode("/global/health", { settings, signal });
  return { version: result?.version || null };
}

function validateModel(model) {
  parseModel(model);
  return model;
}

module.exports = {
  backendName: "opencode",
  OpenCodeError,
  backendSettings,
  disabledTools,
  integer,
  health,
  listModels,
  localFilePart,
  parseModel,
  requestOpenCode,
  runOpenCode,
  usageFromOpenCode,
  validateModel,
  terminalEvidence,
  explicitTerminalFailure,
};
