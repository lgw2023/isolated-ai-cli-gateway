#!/usr/bin/env node

"use strict";

const { backendSettings, runCursor } = require("./cursor-backend");

function usage() {
  process.stdout.write(`Cursor QA runner

Usage:
  printf 'context' | cursor-qa [options] [task]

Options:
  -m, --model <model>  Cursor model id (default: CURSOR_QA_MODEL or auto)
      --mode <mode>    Read-only Cursor mode: ask or plan (default: ask)
      --system <text>  Additional system instruction
      --json           Print machine-readable result
  -h, --help           Show this help

The Linux image does not contain Cursor or its login state. It sends text to
the native macOS Cursor CLI proxy configured by CURSOR_BASE_URL. The proxy
always enables Cursor sandboxing and never passes --force/--yolo.
`);
}

function takeValue(args, index, name) {
  if (index + 1 >= args.length) throw new Error(`${name} requires a value`);
  return args[index + 1];
}

function parseArgs(args) {
  const result = { model: null, mode: null, system: null, json: false, task: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-m" || arg === "--model") {
      result.model = takeValue(args, index, arg);
      index += 1;
    } else if (arg === "--mode") {
      result.mode = takeValue(args, index, arg);
      index += 1;
    } else if (arg === "--system") {
      result.system = takeValue(args, index, arg);
      index += 1;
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

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`cursor-qa: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    usage();
    return;
  }

  const settings = backendSettings();
  const task = args.task.join(" ");
  const result = await runCursor({
    prompt: buildPrompt(task, await readStdin()),
    model: args.model || settings.defaultModel,
    mode: args.mode || settings.defaultMode,
    system: args.system,
    settings,
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify({
      text: result.text,
      model: result.model,
      session_id: result.sessionId,
      duration_ms: result.durationMs,
      duration_api_ms: result.durationApiMs,
      usage: null,
    }, null, 2)}\n`);
  } else {
    process.stdout.write(result.text);
    if (!result.text.endsWith("\n")) process.stdout.write("\n");
    process.stderr.write("token usage: unavailable from Cursor CLI JSON output\n");
    if (result.deleteWarning) process.stderr.write(`warning: ${result.deleteWarning}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`cursor-qa: ${error.message || String(error)}\n`);
  process.exitCode = 1;
});
