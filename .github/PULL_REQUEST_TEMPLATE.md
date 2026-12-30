## Summary

- What changed and why?

## Verification (`npm run check`)

Paste the exact output lines from `npm run check`:

```text
Evidence: core-pipelines sha256:<paste-here>
GuardDiff: <paste-here>
```

## Checklist

- [ ] `npm run check` passes cleanly (`check:privacy`, `check:guards`, `typecheck`, `test`, `verify:pipelines`, `vite build`).
- [ ] Zero new runtime npm dependencies added to `server/` or `bin/`.
- [ ] Any HTTP/SSE or MCP changes are registered in `server/contracts/` and redacted on egress where applicable.
- [ ] Documentation (`README.md` / `docs/`) updated if user-facing behavior changed.
