# SOURCE E: Developer repos - docs only (SECONDARY)

Documentation files (.md) in permitted local project folders. Does NOT search source code,
configs, or other file types.

**Path**: `~/Developer/`

Follow [scope first](../SKILL.md#scope-comes-first). Set `ROOT` to the authorized project
or file. Use a directory only when all matching files are in scope. Otherwise pass
individual files after filtering paths, exclusions and dates. Markdown only.

## Strategy E1: Broad triage (.md files only)
```bash
rg -l -i -g '*.md' --glob '!.git' --glob '!node_modules' \
  -F -- "${KEYWORD:?}" "${ROOT:?}" | head -30
```

## Strategy E2: Scoped search (when topic maps to a known project)
```bash
rg -l -i -g '*.md' -F -- "${KEYWORD:?}" "${ROOT:?}"
```

## Strategy E3: Architecture docs fast-path (CONTEXT.md, ADRs, READMEs)
```bash
rg -l -i --max-depth 4 -g 'CONTEXT.md' -g 'ADR*.md' -g 'README*.md' \
  -F -- "${KEYWORD:?}" "${ROOT:?}"
```

## Strategy E4: Read a file for full context
Use `read` tool on the matching file path.

## Citation format
Cite as: `Developer: <repo-name>/<relative-path>:<line>` (e.g. `Developer: grafana-improvements/CONTEXT.md:42`).
