#!/usr/bin/env node

"use strict";

const { backendSettings, runOpenCode } = require("./opencode-backend");

function usage() {
  process.stdout.write(`OpenCode QA runner

Usage:
  printf 'context' | opencode-qa [options] [task]

Options:
  -m, --model <provider/model>  OpenCode model (default: OPENCODE_QA_MODEL)
      --agent <name>            OpenCode agent (default: OPENCODE_QA_AGENT or plan)
      --variant <name>          Provider-specific model variant
      --system <text>           Additional system instruction
      --image <absolute-path>   Add a host-local image/file; repeatable
      --file <absolute-path>    Alias for --image; repeatable
      --keep-session            Keep the OpenCode session in the host database
      --allow-tools             Do not disable OpenCode tools for this request
      --json                    Print machine-readable result
  -h, --help                    Show this help

The Linux image does not contain OpenCode. It calls the native macOS
OpenCode server configured by OPENCODE_BASE_URL and reuses that server's
normal HOME, config, credentials, database, and caches.
`);
}

function takeValue(args, index, name) {
  if (index + 1 >= args.length) throw new Error(`${name} requires a value`);
  return args[index + 1];
}

function parseArgs(args) {
  const result = {
    model: null,
    agent: null,
    variant: null,
    system: null,
    images: [],
    keepSession: process.env.OPENCODE_QA_KEEP_SESSION === "1",
    disableTools: process.env.OPENCODE_QA_DISABLE_TOOLS !== "0",
    json: false,
    task: [],
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-m" || arg === "--model") {
      result.model = takeValue(args, index, arg);
      index += 1;
    } else if (arg === "--agent") {
      result.agent = takeValue(args, index, arg);
      index += 1;
    } else if (arg === "--variant") {
      result.variant = takeValue(args, index, arg);
      index += 1;
    } else if (arg === "--system") {
      result.system = takeValue(args, index, arg);
      index += 1;
    } else if (arg === "--image" || arg === "--file") {
      result.images.push(takeValue(args, index, arg));
      index += 1;
    } else if (arg === "--keep-session") {
      result.keepSession = true;
    } else if (arg === "--allow-tools") {
      result.disableTools = false;
    } else if (arg === "--json") {
      result.json = true;
    } else if (arg === "--") {
      result.task.push(...args.slice(index + 1));
      break;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      result.task.push(arg);
    }
  }
  return result;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

function buildPrompt(task, stdin) {
  const instruction = task.trim() || "只分析 stdin 中的内容，简短报告明确问题。";
  if (!stdin) return instruction;
  return `${instruction}\n\n<stdin>\n${stdin}\n</stdin>`;
}

function formatted(value) {
  return Number(value || 0).toLocaleString("en-US");
}

function printTokenUsage(usage) {
  process.stderr.write("token usage\n");
  process.stderr.write(
    `input tokens: ${formatted(usage.inputTokens)} ` +
      `(uncached: ${formatted(usage.uncachedInputTokens)}; ` +
      `cached: ${formatted(usage.cachedTokens)}; ` +
      `cache write: ${formatted(usage.cacheWriteTokens)})\n`,
  );
  process.stderr.write(
    `output tokens: ${formatted(usage.outputTokens)} ` +
      `(visible: ${formatted(usage.visibleOutputTokens)}; ` +
      `reasoning: ${formatted(usage.reasoningTokens)})\n`,
  );
  process.stderr.write(`total tokens: ${formatted(usage.totalTokens)}\n`);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`opencode-qa: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    usage();
    return;
  }

  const settings = backendSettings();
  const stdin = await readStdin();
  const task = args.task.join(" ");
  const result = await runOpenCode({
    prompt: buildPrompt(task, stdin),
    model: args.model || settings.defaultModel,
    agent: args.agent || settings.defaultAgent,
    variant: args.variant,
    system: args.system,
    images: args.images,
    keepSession: args.keepSession,
    disableTools: args.disableTools,
    title: task || "isolated stdin QA",
    settings,
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify({
      text: result.text,
      model: result.model,
      session_id: args.keepSession ? result.sessionId : null,
      usage: {
        input_tokens: result.usage.inputTokens,
        input_tokens_details: {
          uncached_tokens: result.usage.uncachedInputTokens,
          cached_tokens: result.usage.cachedTokens,
          cache_write_tokens: result.usage.cacheWriteTokens,
        },
        output_tokens: result.usage.outputTokens,
        output_tokens_details: {
          visible_tokens: result.usage.visibleOutputTokens,
          reasoning_tokens: result.usage.reasoningTokens,
        },
        total_tokens: result.usage.totalTokens,
      },
    }, null, 2)}\n`);
  } else {
    process.stdout.write(result.text);
    if (!result.text.endsWith("\n")) process.stdout.write("\n");
    printTokenUsage(result.usage);
  }
  if (result.deleteWarning) process.stderr.write(`warning: ${result.deleteWarning}\n`);
}

main().catch((error) => {
  process.stderr.write(`opencode-qa: ${error.message || String(error)}\n`);
  process.exitCode = 1;
});
