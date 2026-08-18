#!/usr/bin/env node

"use strict";

const { spawn } = require("node:child_process");
const readline = require("node:readline");

const realCodex = process.env.CODEX_QA_REAL_BIN || "/usr/local/bin/codex-real";
const args = process.argv.slice(2);

function exitFromChild(code, signal) {
  if (Number.isInteger(code)) {
    process.exitCode = code;
    return;
  }

  const signalExitCodes = {
    SIGHUP: 129,
    SIGINT: 130,
    SIGTERM: 143,
  };
  process.exitCode = signalExitCodes[signal] || 1;
}

function runPassthrough() {
  const child = spawn(realCodex, args, { stdio: "inherit", env: process.env });
  forwardSignals(child);
  child.on("error", (error) => {
    process.stderr.write(`codex wrapper error: ${error.message}\n`);
    process.exitCode = 1;
  });
  child.on("close", exitFromChild);
}

function forwardSignals(child) {
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (!child.killed) {
        child.kill(signal);
      }
    });
  }
}

function integer(value) {
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}

function formatted(value) {
  return integer(value).toLocaleString("en-US");
}

function printUsage(usage) {
  const input = integer(usage.input_tokens);
  const cached = integer(usage.cached_input_tokens);
  const cacheWrite = integer(usage.cache_write_input_tokens);
  const output = integer(usage.output_tokens);
  const reasoning = integer(usage.reasoning_output_tokens);
  const uncached = Math.max(0, input - cached);
  const rawTotal = input + output;
  const effectiveTotal = uncached + output;

  process.stderr.write("token usage\n");
  process.stderr.write(
    `input tokens: ${formatted(input)} ` +
      `(cached: ${formatted(cached)}; uncached: ${formatted(uncached)}; ` +
      `cache write: ${formatted(cacheWrite)})\n`,
  );
  process.stderr.write(
    `output tokens: ${formatted(output)} (reasoning: ${formatted(reasoning)})\n`,
  );
  process.stderr.write(
    `total tokens: ${formatted(rawTotal)} ` +
      `(effective non-cached + output: ${formatted(effectiveTotal)})\n`,
  );
}

function printAgentMessage(text) {
  const message = typeof text === "string" ? text : "";
  process.stdout.write(message);
  if (!message.endsWith("\n")) {
    process.stdout.write("\n");
  }
}

function printError(message) {
  process.stderr.write(`codex error: ${message || "unknown error"}\n`);
}

function handleEvent(event) {
  if (!event || typeof event !== "object") {
    return;
  }

  if (event.type === "turn.completed") {
    printUsage(event.usage || {});
    return;
  }

  if (event.type === "turn.failed" || event.type === "error") {
    printError(event.error?.message || event.message || JSON.stringify(event));
    return;
  }

  if (event.type !== "item.completed" || !event.item) {
    return;
  }

  const item = event.item;
  if (item.type === "agent_message") {
    printAgentMessage(item.text);
    return;
  }

  if (item.type === "error") {
    printError(item.message || JSON.stringify(item));
    return;
  }

  if (item.type === "command_execution") {
    if (item.command) {
      process.stderr.write(`[codex command] ${item.command}\n`);
    }
    if (item.aggregated_output) {
      process.stderr.write(item.aggregated_output);
      if (!item.aggregated_output.endsWith("\n")) {
        process.stderr.write("\n");
      }
    }
    return;
  }

  // Preserve visibility for uncommon completed item types without depending on
  // Codex's evolving JSONL schema.
  process.stderr.write(`[codex ${item.type || "item"}] ${JSON.stringify(item)}\n`);
}

const tokenStatsEnabled = process.env.CODEX_QA_TOKEN_STATS !== "0";
const isExec = args[0] === "exec" || args[0] === "e";
const explicitJson = args.includes("--json");

if (!tokenStatsEnabled || !isExec || explicitJson) {
  runPassthrough();
} else {
  const childArgs = [args[0], "--json", ...args.slice(1)];
  const child = spawn(realCodex, childArgs, {
    stdio: ["inherit", "pipe", "inherit"],
    env: process.env,
  });
  forwardSignals(child);

  child.on("error", (error) => {
    process.stderr.write(`codex wrapper error: ${error.message}\n`);
    process.exitCode = 1;
  });

  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    try {
      handleEvent(JSON.parse(line));
    } catch {
      // Help/version output and future non-JSON diagnostics remain visible.
      process.stdout.write(`${line}\n`);
    }
  });

  child.on("close", exitFromChild);
}
