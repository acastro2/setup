# Provenance — impeccable skill

Pinned snapshot of `pbakaus/impeccable`.

| Field | Value |
| --- | --- |
| Upstream | https://github.com/pbakaus/impeccable |
| Engine version | `0.1.53` (`scripts/VERSION`) |
| Upstream tag | `engine-v0.1.53` (`34c5628`) |
| Submodule | `skills/_upstream/impeccable`, pinned 2026-12-15 |
| Upstream license | Apache-2.0 |

## Local security patches (applied 2026-12-10, re-applied 2026-12-15)

Re-apply these minimal local patches to `scripts/live-browser.js` (carried in `skills/upstream-steering/impeccable/patch/0001-local-edits.patch`) on every upstream refresh until upstream fixes them:

1. **`renderComponentTiles` (`innerHTML` sanitization)**: sanitize `c.html` before assigning `container.innerHTML` inside the component preview shadow root (drops `<script>`, `<iframe>`, `<object>`, `<embed>`, `<base>`, `<meta>`, `<link>`, `<foreignObject>`, all `on*` event handler attributes, and `javascript:`/`vbscript:`/`data:text/html` URI attributes; uses `DOMParser` when available with a string fallback).
2. **`sessionStorage` token isolation**: derive a non-reversible 64-bit FNV-1a hex `SESSION_TAG` from `TOKEN` and store that tag instead of raw `TOKEN` in `manualApplyStateKey()` and `EXITED_KEY`.

## Known upstream limitation (not patched locally)

- **Helper URL query token (`?token=TOKEN`)**: `live-browser.js` sends `TOKEN` in the URL query string on localhost `fetch()` and `EventSource` calls because the external compiled helper binary authorizes cross-origin CORS preflights via the URL query parameter (see comment at `sendEvent` in `scripts/live-browser.js`) and browser `EventSource` cannot set custom headers. Changing this locally would break the helper protocol; it must be fixed in the upstream helper binary and `live-browser.js` together.
