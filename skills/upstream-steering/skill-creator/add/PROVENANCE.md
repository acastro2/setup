# Provenance — skill-creator local security patches

The upstream creators are built from the `skills/_upstream/openai-skills` and `skills/_upstream/anthropics-skills` submodules; vendored upstream commits and licenses live in `vendor/PROVENANCE.md` (Codex from `openai/skills` at `49f948f`, Claude from `anthropics/skills` at `34040c9`).

The vendored Claude copy (`vendor/claude/`) carries four minimal local security patches applied on 2026-12-10, carried in `skills/upstream-steering/skill-creator/patch/0002-claude-security.patch`. Re-apply these on every upstream refresh until upstream fixes them:

1. **`vendor/claude/eval-viewer/generate_review.py` (CSRF + script-tag XSS)**
   - `ReviewHandler.do_POST` on `/api/feedback`: require `Host` in `{127.0.0.1:<port>, localhost:<port>}`, validate `Origin` (or `Referer` when `Origin` is absent) against `http://127.0.0.1:<port>` and `http://localhost:<port>`, and require `Content-Type: application/json` (403 on bad host/origin/referer, 415 on non-JSON).
   - `generate_html`: escape `<`, `>`, `&`, U+2028, and U+2029 in `data_json` (`\u003c`, `\u003e`, `\u0026`, `\u2028`, `\u2029`) before substituting into the inline `<script>` block.
2. **`vendor/claude/eval-viewer/viewer.html` (DOM XSS)**
   - `escapeHtml`: handle `null`/`undefined`, stringify, and escape `"` as `&quot;` and `'` as `&#39;` for attribute safety.
   - `renderGrades` and `renderBenchmark`: wrap all interpolated summary, metadata, delta, config label, run number, and error fields in `escapeHtml()`.
3. **`vendor/claude/scripts/run_eval.py` (unrestricted `claude -p` tools + orphan children)**
   - `run_single_query`: pass `--strict-mcp-config --tools Skill,Read`, use an allowlisted `env` (excluding `CLAUDECODE` and ambient secrets), spawn with `start_new_session=True`, and terminate the whole process group with `os.killpg(process.pid, signal.SIGKILL)` in `finally`.
4. **`vendor/claude/scripts/improve_description.py` (unrestricted `claude -p` tools + prompt breakout)**
   - `_call_claude`: pass `--strict-mcp-config --tools ""`, run in an empty temp `cwd` with `start_new_session=True`, and pass an allowlisted `env` (excluding `CLAUDECODE` and ambient secrets).
   - `improve_description`: neutralize closing `</skill_content>` tags in `skill_content` before embedding into the XML-delimited prompt.
