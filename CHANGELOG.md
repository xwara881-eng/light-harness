# Changelog

## 1.0.4 - 2026-12-13

- Add Bing as a third web-search source after DuckDuckGo HTML and Lite. Continue
  to the next source when DNS validation, networking, HTTP status, or result
  parsing fails; report an error if no source returns real results.
- Add regression coverage for Bing parsing and DuckDuckGo DNS failures.

## 1.0.3 - 2026-12-13

Maintenance release. Preserves the five-tool Legacy product surface.

- Keep the original and latest user requests during context compaction; compact atomically, report overflow without losing the next request, and count compaction only when applied.
- Bound compaction and tokenizer caches; align token estimates and tool schemas with the wire request; propagate cancellation during token counting.
- Apply configuration changes transactionally; isolate wizard credentials; do not reuse a saved API key against a different server; validate numeric settings and model selection.
- Hide API-key input in the editor; validate configs and save atomically; avoid passing `HARNESS_API_KEY` and test fixtures into child shells.
- Require a complete SSE `[DONE]` before interpreting fallback text as tool calls. Reject server error frames, invalid responses, incomplete calls, and malformed call groups; restrict retries and cap error bodies.
- Pin public web connections to resolved addresses; keep DNS within the request deadline; improve DuckDuckGo attribute parsing and distinguish unavailable search from fabricated results.
- Make file updates atomic, bounded, cancellation-aware, race-checked, and strict UTF-8. Reject overlapping edit matches and preserve shell exit/timeout status after truncation.
- Preserve streamed text across chunk boundaries, retain bracketed-paste content, sanitize terminal control codes, refresh the model banner, and clean up TUI state.
- Process piped requests in order, support positional one-shot questions, and reject non-interactive shell confirmations with a nonzero status.
- Add regression coverage, reproducible live compaction checks, a clean source export, checksummed release archives, and cross-platform GitHub Actions.

Known environment limitation: live web search cannot be confirmed when a network resolver returns a prohibited/private address. The test records that condition separately and fails closed.
