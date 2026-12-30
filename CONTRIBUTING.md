# Contributing to Yunna

Thank you for your interest in improving Yunna. Whether you are adding a new AI collector, fixing a cost/cache edge case, or improving documentation, this guide outlines the shortest path from fork to merged PR.

## Prerequisites

- **Node.js ≥ 24** (uses built-in `node:sqlite`, `node:test`, and native ESM; zero runtime npm dependencies in `server/` and `bin/`).
- **Git** (installing dependencies automatically configures `.githooks/pre-push`).

## Local Setup

```bash
git clone https://github.com/MushoC/yunna.git
cd yunna
npm install
npm run check
```

To iterate on the web UI and local backend side by side:

```bash
npm run dev:server   # starts local API/SSE backend without opening a browser
npm run dev:web      # starts Vite dev server with hot reload
```

## Architectural Boundaries

Before opening a PR, please respect Yunna's core engineering invariants (also enforced automatically by `npm run check`):

1. **Zero runtime npm dependencies in `server/` and `bin/`**: Use Node.js ≥ 24 built-ins only.
2. **Strict unidirectional module DAG**: `server/lib` → `server/contracts` → `server/core-db` / `collectors` / `pricing` → `server/projections` → `server/server.mjs` (enforced by `scripts/check-ast-guards.mjs`).
3. **Single source of truth for contracts**:
   - HTTP/SSE routes live in `server/contracts/api-contract.mjs`.
   - Recall MCP tools live in `server/contracts/recall-tools.mjs`.
4. **Read-only collectors & honest metrics**: Never mutate source AI logs or user repos; never fabricate `0%` or `$0.00` when cache telemetry or verified pricing is absent (`—` / `null` only).
5. **No waiver increases**: Do not add inline lint suppressions or increase `scripts/guard-waivers.json` (baseline: `0`).

## Adding a New Collector

Yunna exposes a pluggable `CollectorPlugin` interface for observing additional AI CLIs or desktop clients (such as Cursor or OpenCode). Read [docs/writing-a-collector.md](docs/writing-a-collector.md) for the exact interface, normalization rules, and test checklist.

## Verification & Pull Request Checklist

Every PR must pass the single verification entry point locally before push:

```bash
npm run check
```

This runs all 4 quality layers:
1. `check:privacy` — public-repo privacy & secret sanitization scan
2. `check:guards` — AST anti-slop & module DAG layer enforcement
3. `typecheck` — strict TypeScript check for both frontend and server (`checkJs`)
4. `test` + `verify:pipelines` + `vite build` — unit/integration test suite, deterministic 4-pipeline verifier, and production bundle

Include the exact `Evidence: core-pipelines sha256:<hex>` and `GuardDiff:` lines printed by `npm run check` in your PR description.

## Code of Conduct

Participation in this project is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).
