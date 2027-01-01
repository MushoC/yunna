# Yunna — Agent Working Contract (4-Layer Inverted Pyramid)

Yunna enforces quality from the bottom up via a strict **4-layer inverted pyramid**:

| Layer | Enforcement | Location |
|---|---|---|
| **L0 · Architecture & Contracts** | Single HTTP/SSE & MCP contract tables, strict unidirectional module DAG (`server/lib` → `server/contracts` → `server/core-db` / `collectors` / `pricing` → `server/projections` → `server/server.mjs`), zero runtime npm deps in `server/` & `bin/` | `server/contracts/`, `scripts/check-ast-guards.mjs` (`no-layer-violation`) |
| **L1 · Static Guards & Privacy Gate** | Zero-waiver AST anti-slop rules (`no-silent-catch`, `no-inline-suppression`, `no-ts-type-escape`, `no-test-env-in-prod`, `no-hotpath-sync-io`) + strict public-repo privacy gate + `tsc` (`checkJs`) | `scripts/check-ast-guards.mjs`, `scripts/guard-waivers.json` (baseline: `0`), `scripts/check-privacy.mjs`, `tsconfig.server.json` |
| **L2 · Deterministic Tests & Verifier** | Unit/integration tests (`node:test`) + deterministic 4-pipeline & 31-route verifier (34 contracts) emitting reproducible `Evidence: sha256` + Vite production build | `tests/*.test.mjs`, `scripts/verify-pipelines.mjs` |
| **L3 · Concise Working Contract** | Hard invariants & 10-second cross-agent review protocol only (never duplicate machine-checked rules here) | `AGENTS.md` |

## Hard Boundaries
1. **Read-only local observability + Egress-Only secret redaction**: never mutate source AI logs or user repositories; all MCP/public egress must pass `server/lib/egress-redact.mjs` and `scripts/check-privacy.mjs`.
2. **Zero new runtime npm dependencies**: `server/` and `bin/` use Node.js ≥ 24 built-ins only (including `node:sqlite`).
3. **Single source of truth**: HTTP/SSE routes live only in `server/contracts/api-contract.mjs`, and MCP tools live only in `server/contracts/recall-tools.mjs`.

## Single Verification Entry Point
Run the exact same command locally, in `.githooks/pre-push` (installed automatically via `npm install`), and in GitHub Actions CI:

```bash
npm run check
```

## 10-Second Cross-Agent Review Protocol
- **Author handoff**: include the exact lines printed by `npm run check`:
  - `Evidence: core-pipelines sha256:<hex>`
  - `GuardDiff: none | GUARD_FILES_CHANGED: [...]`
  - Summary of any contract (`server/contracts/`) or egress/privacy changes.
- **Reviewer checklist**:
  1. Run `npm run check` and confirm the `sha256` matches the author's `Evidence:` line.
  2. Inspect every file listed in `GuardDiff:` (never allow waiver increases or inline suppressions).
  3. Manually review only `server/contracts/`, egress redaction, and the new business branch.
