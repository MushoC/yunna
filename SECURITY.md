# Security Policy

## Security & Privacy Architecture

Yunna is designed as a **local-first, read-only observability board**:

- **Zero cloud relay**: All indexed session timelines, cost ledgers, and search indexes stay on your own machine in `~/.yunna/host.db` (Node.js ≥ 24 built-in `node:sqlite`).
- **Read-only by default**: Collectors only read local AI session logs and never edit repositories, mutate source logs, or inspect API keys.
- **Egress-only redaction**: Every read-only Recall MCP response and shareable handoff / audit prompt passes through `server/lib/egress-redact.mjs`, stripping common credential patterns, private paths, and sensitive tokens on egress.
- **Isolated execution boundary**: Optional billable job submission lives strictly in the separate `yunna-agy-bridge` binary (`bin/yunna-agy-bridge.mjs`), never in the board HTTP server or Recall MCP server.
- **Automated sanitization gate**: `npm run check:privacy` (`scripts/check-privacy.mjs`) runs locally (via `.githooks/pre-push`) and in CI to prevent personal paths, emails, private Tailnet hostnames, and API keys from entering tracked files.
- **Verified release upgrades**: `yunna upgrade` verifies matching GitHub Release tarball SHA-256 checksums before installation and disables npm lifecycle scripts.

## Supported Versions

| Version | Supported |
|---|---|
| `0.2.x` | Yes |
| `< 0.2.0` | No — please upgrade to `0.2.x` |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues.**

Instead, report vulnerabilities privately through GitHub Security Advisories:

- Open a private advisory at **[https://github.com/MushoC/yunna/security/advisories/new](https://github.com/MushoC/yunna/security/advisories/new)**

Please include:
1. Affected version (`yunna --version` or commit SHA) and OS / Node.js version.
2. Clear reproduction steps or a minimal proof-of-concept payload.
3. Expected security boundary vs. observed behavior (for example, egress redaction bypass, unauthorized loopback/Hub access, archive path traversal, or command injection).

You can expect an initial acknowledgement within **5 business days**, followed by a coordinated fix and release advisory once verified.
