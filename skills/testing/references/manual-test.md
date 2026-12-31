# Manual test protocol

This protocol is a collect-only manual acceptance gate over a real running UI, API, CLI, job, or infra change. Unit tests and mocks hide live failures, and mid-pass fixes hide the rest of the bugs.

## Contents

- [Workflow](#workflow)
- [Core invariants](#core-invariants)
- [The 4 axes](#the-4-axes)
- [Report format](#report-format)
- [Anti-patterns](#anti-patterns)
- [Sources](#sources)

## Workflow

```mermaid
flowchart LR
  T[Live target ready] --> L[Build 100% flow ledger]
  L --> W["Walk all flows: collect-only, zero fixes"]
  W --> G[Grade 4 axes]
  G --> C[Clean up tabs, servers, smoke data]
  C --> R[Verdict-first report]
  R --> F[Fix all in parallel]
  F --> D[Redeploy and redo pass]
```

## Core invariants

1. **Real target only.** Never claim unit tests, Vitest, Jest, mocked Playwright, or code reading proves the change.
   - **UI targets:** Drive Alex's real logged-in browser through [browser-control](../../browser-control/SKILL.md) (`browse` MCP or `browse` CLI). Never use headless Playwright or `curl` for authenticated UI. Call `handoff` for SSO, 2FA, or passkeys.
   - **Non-UI targets (API, CLI, MCP, worker, infra):** Run the real binary, endpoint, or side-by-side live stack (for example, `main` on `:9301` vs the PR branch on `:9302`). Send real calls and compare payloads, hashes, or live state.
2. **Collect-only. Fix nothing mid-pass.** Edit zero product code, tests, or config during the pass. Write each finding to the report as you find it so an interrupted pass still leaves a complete record.
3. **100% flow ledger. Never stop at the first blocker.** Before acting, list every route, tab, button, modal, form, filter, command, endpoint, user role, and key state in scope. Walk every item. If one path is blocked (for example, cookie auth blocks writes), work around it safely to test everything else (for example, test read paths with a token) and list every blocked or skipped path under `What I did not test`.
4. **Deploy-gated and redo after fixes.** For deployed changes, wait for CI and rollout through `babysitter` (never sleep-poll in the main session). Run the live pass on Dev first and on Prod after rollout. After fixes ship and redeploy, redo the live pass. Never accept unit tests as proof for a follow-up fix.
5. **Safety and cleanup.**
   - **Local, dev, staging:** Run full CRUD end to end with realistic data.
   - **Production:** Create one clearly tagged smoke entity (for example, `e2e-smoke-v1.0.82-2026-12-08`), run create, read, edit, and delete on that entity only, and delete it after. Never touch real user data. Ask for confirmation before any irreversible external action (billing, messages to real users, bulk writes).
   - **Cleanup:** Close every browser tab you opened, stop local servers or containers you started, and confirm smoke entities are deleted. State cleanup status in the report. When writing a pre-run test plan before a browser or target is attached, include these cleanup steps (close opened tabs, stop servers, confirm smoke entity deletion) in the plan.

## The 4 axes

Grade all four axes on every pass. Each axis has its own pass or fail status.

### 1. Correctness (functional)

- **UI:** Click every nav item, control, modal, filter, sort, pagination control, refresh and back-button transition, and user role. Test valid, empty, invalid, boundary, and double-submit form states. Inspect console errors and 4xx/5xx network responses on every route. Reproduce each interactive bug once before logging it. Attach step screenshots for interactive bugs, or one annotated screenshot for static bugs.
- **Non-UI:** Record a probe table with exact columns:

| # | Heuristic | Input | Status/Exit | Time (ms) | Size | stderr | Finding |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Happy path | `GET https://app.staging.example.com/api/items` | `200` | `84` | `1.4 KB` | none | Pass |

Cover all five probe heuristics:

- **Happy path:** Standard valid input returns expected status, shape, and side effects.
- **Goldilocks bounds:** Empty, one item, max limit, and invalid input.
- **Happy-Path Divergence:** Change one field or flag at a time to test validation and error handling.
- **CRUD sweep:** Run create, read, update, delete, and read-after-delete in order.
- **Telemetry Deepening:** On slow or noisy responses, inspect logs, headers, or traces to find the root hop.

### 2. Performance ("blazing fast", measured in `ms`)

- **Metric-Honesty Rule:** Never invent or estimate numbers. Label every figure with its source (`live browser`, `API probe`, `cold`, or `warm`). Write `not measured` when a tool did not capture a metric.
- **UI metrics:** Capture TTFB, FCP, LCP, CLS (unitless), INP or interaction latency, key API `p50`/`p95` in `ms`, and cold JS transfer in KB.
  - **Budgets:** Interactions `< 200 ms`, LCP `< 1500 ms` target (`< 2500 ms` hard cap), CLS `< 0.1`.
  - Grade `500` to `800 ms` per hop as **not blazing fast**, even when the feature works.
- **Non-UI metrics:** Capture per-call latency (`p50`/`p95` in `ms`), cold vs warm timing, and payload size. Flag latency cliffs and N+1 hops.

### 3. Usability and accessibility

- Run `axe-core` (WCAG 2.2 AA) on every UI route. Target `0` violations.
- Automated scans cover only part of WCAG. Never call a screen accessible from `axe-core` alone.
- Manually verify keyboard `Tab` order, visible focus rings, `Escape` closing overlays, skip links, dark and light mode contrast, and breakpoints (`375 px`, `768 px`, `1440 px`).
- Check interaction friction: loading states, confirm or undo on destructive actions, empty-submit disabled or validated, clipboard copy feedback, and clear error recovery.

### 4. Obviousness and coherence

- Walk each user journey as a first-time user through **understand -> decide -> act -> recover**.
- Flag missing or buried nav entries, duplicate or mismatched page titles and URLs, fake buttons (controls that do nothing or only print a CLI command), contradictory empty states, leaked internal jargon (raw git SHAs, internal IDs, manifests), and unclear primary actions.
- Name the exact element and what breaks the mental model. Never write vague opinions like "feels confusing".

## Report format

Follow [terminal-report](../../terminal-report/SKILL.md) for chat output. Keep the terminal reply within the 40 to 60 row budget. For long passes, write full details to a scratch report file (such as `/tmp/opencode/manual-test-<target>-<date>.md` or `/tmp/manual-test-<target>-<date>.md`) and put the Verdict, coverage denominator, speed table, top defects, and file path in chat.

Use these six numbered section titles in exact order verbatim: `1. Verdict` (on line 1), `2. Not working`, `3. Not blazing fast`, `4. Not obvious / Usability and a11y`, `5. Verified working`, and `6. What I did not test and cleanup`.

Line 1 of the reply MUST start with the verdict word (`SHIP`, `SHIP WITH FIXES`, `DO NOT SHIP`, or `INCONCLUSIVE`). Never open with a caveat, disclaimer, or meta-note.

For non-UI targets (API, CLI, MCP, worker), always include the exact 8-column probe table (`| # | Heuristic | Input | Status/Exit | Time (ms) | Size | stderr | Finding |`) with every probe tagged by its heuristic (`Happy path`, `Goldilocks bounds`, `Happy-Path Divergence`, `CRUD sweep`, `Telemetry Deepening`).

### 1. Verdict (first line)

Start line 1 with one verdict word (`SHIP`, `SHIP WITH FIXES`, `DO NOT SHIP`, or `INCONCLUSIVE`). Never open with a caveat, disclaimer, or meta-note. Follow immediately with separate grades for `Correctness`, `Performance`, `Usability/a11y`, and `Obviousness`, plus the coverage denominator (`X/Y flows exercised`).

| Verdict | Rule |
| --- | --- |
| `DO NOT SHIP` | Any Blocker bug or broken core flow |
| `SHIP WITH FIXES` | Major or Minor bugs, slow hops (`500` to `800 ms`+), or unclear flows |
| `SHIP` | All 4 axes pass with measured proof and zero open defects |
| `INCONCLUSIVE` | A required check, role, or environment could not run |

### 2. Not working (Broken / Bugs)

List each bug with severity (`Blocker`, `Major`, `Minor`), route or endpoint, repro steps, and real proof (screenshot path, HTTP status code, console error, or probe output).

### 3. Not blazing fast (Speed table in ms)

| Flow / Endpoint | Source (cold/warm) | Metric | Measured | Target | Status |
| --- | --- | --- | --- | --- | --- |
| `/items` initial load | live browser (cold) | LCP | `1180 ms` | `< 1500 ms` | Pass |

For non-UI targets (API, CLI, MCP, worker), also include the exact 8-column probe table (`| # | Heuristic | Input | Status/Exit | Time (ms) | Size | stderr | Finding |`) with every probe tagged by its heuristic (`Happy path`, `Goldilocks bounds`, `Happy-Path Divergence`, `CRUD sweep`, `Telemetry Deepening`).

### 4. Not obvious / Usability and a11y

For each finding, name the exact element and route, the broken link in `understand -> decide -> act -> recover` or the failed WCAG check, and one concrete fix.

### 5. Verified working

Compact list of flows and checks that passed with real evidence.

### 6. What I did not test and cleanup

List every blocked or skipped flow, role, or metric with its exact reason. Confirm that all opened browser tabs, local servers, containers, and smoke entities were cleaned up.

## Anti-patterns

Reject a manual test pass on sight if it does any of these:

- Substitutes unit tests, Vitest, or mocked E2E for live runs.
- Fixes bugs during the audit pass.
- Stops at the first bug or auth blocker.
- Claims "works" or "fast" without a flow ledger and measured `ms` table.
- Skips the live re-test after pushing a fix.
- Leaves test tabs, local servers, or smoke entities behind.

## Sources

Original writing adapting mechanics (no verbatim copies) from six public skills:

- `garrytan/gstack` (`/qa-only`, MIT): collect-only pass discipline and report structure.
- `vercel-labs/agent-browser` (`dogfood`, Apache-2.0): flow ledger, repro-before-logging, and cleanup rules.
- `affaan-m/ecc` (`browser-qa`, MIT): console, network, form-state, and responsive sweeps.
- `bdfinst/agentic-dev-team` (`exploratory-testing`, MIT): probe table and non-UI heuristics (Goldilocks, Happy-Path Divergence, CRUD sweep, Telemetry Deepening).
- `addyosmani/agent-skills` (`web-performance-auditor`, MIT): Metric-Honesty Rule, CWV budgets, and cold vs warm measurement.
- `sabirmgd/ux-audit` (`ux-audit`, MIT): WCAG 2.2 AA plus manual keyboard/focus checks and first-time user journey critique.
