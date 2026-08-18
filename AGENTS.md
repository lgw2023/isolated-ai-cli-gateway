# Repository Guidelines

## Project Structure & Module Organization

This repository provides isolated QA runners and OpenAI-compatible gateways for Codex, Cursor, and OpenCode. Files live at the repository root:

- `*-backend.js` implements host-service adapters.
- `*-openai-api.js` exposes compatibility endpoints.
- `*-host.js` and `*-host.sh` manage authenticated host proxies.
- `*-qa-run.js` provides one-shot runner entry points.
- `Dockerfile.*` builds the lane-specific runner and API images.
- `*.test.js` contains colocated Node tests.
- `README.md` is the overview; `*-qa-usage.md` files are detailed runbooks.

Runtime state belongs only in `.cursor-qa-runtime/` or `.opencode-qa-runtime/`. These directories are local artifacts, not source.

## Build, Test, and Development Commands

Run commands from the repository root.

```bash
node --test *.test.js
for file in *.js; do node --check "$file"; done
for file in *.sh; do sh -n "$file"; done
docker build -f Dockerfile.cursor-runner -t cursor-qa:runner .
docker build -f Dockerfile.opencode-api -t opencode-qa:api .
```

The first command runs the offline unit suite; the next two check JavaScript and POSIX shell syntax. Use the matching Dockerfile and established image name. Consult the lane-specific guide before live smoke tests.

## Coding Style & Naming Conventions

Use CommonJS modules, `"use strict"`, two-space indentation, semicolons, and trailing commas in multiline JavaScript. Prefer `camelCase` for functions and variables, `PascalCase` for error classes, and uppercase snake case for environment variables such as `CURSOR_QA_MODEL`. Keep shell scripts compatible with `/bin/sh`, quote expansions, and use lowercase snake case for local variables. No formatter is configured, so preserve nearby style.

## Testing Guidelines

Use `node:test` with `node:assert/strict`. Name new tests `component.test.js` and keep them deterministic: bind temporary servers to `127.0.0.1`, avoid real credentials, and clean up processes in `finally` blocks. Add tests for validation, authentication boundaries, error mapping, and API compatibility whenever those paths change.

## Commit & Pull Request Guidelines

Use Conventional Commit subjects such as `feat: add cursor model validation`, `fix: close aborted requests`, or `docs: clarify gateway setup`. Pull requests should identify the affected lane, summarize behavior and security impact, list commands run, and link relevant issues. Include request/response samples for API changes.

## Security & Configuration Tips

Never commit runtime directories, `auth.json`, `.env` files, API keys, bearer tokens, passwords, logs, or personal account identifiers. Keep credentials on the host or in private Docker volumes, use placeholders in documentation, and inspect staged files before every push.
