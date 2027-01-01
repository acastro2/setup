# SOURCE F: OneDrive Architecture (SECONDARY)

Formal architecture documents: ADRs, Solution Architecture Docs (SAD), Security Improvement
Plans (SIP), tech briefs, GenAI policy, and templates.

**Path**: discovered, never hardcoded. The mount folder carries the tenant name, which differs per person and changes when the tenant is renamed, so resolve it once per session:

```bash
ARCH_DIR=$(ls -d "$HOME"/Library/CloudStorage/OneDrive-*/"Architecture - Documents" 2>/dev/null | head -1)
[ -n "$ARCH_DIR" ] || ARCH_DIR=$(ls -d "$HOME"/OneDrive*/OneDrive*/"Architecture - Documents" 2>/dev/null | head -1)
[ -n "$ARCH_DIR" ] || ARCH_DIR=$(ls -d "$HOME"/OneDrive*/"Architecture - Documents" 2>/dev/null | head -1)
[ -n "$ARCH_DIR" ] || echo "No OneDrive Architecture folder; list $HOME/Library/CloudStorage" >&2
```
(The `Architecture-Architects Internal - Documents/` folder is a mirror; skip it to avoid dupes.)

Follow [scope first](../SKILL.md#scope-comes-first). `ARCH_DIR` locates the store,
not the search scope. Select permitted `FILES` under it by path, date and exclusions
before opening or extracting documents. Never expand a named path to the full library.

## Strategy F1: Search markdown/text files (fast)
```bash
for f in "${FILES[@]}"; do rg -l -i -F -- "${KEYWORD:?}" "$f"; done
```

## Strategy F2: Search .docx files (extract text on the fly)
```bash
for f in "${FILES[@]}"; do
  [[ $f == *.docx ]] || continue
  textutil -convert txt -stdout "$f" | grep -Fiq -- "${KEYWORD:?}" && printf '%s\n' "$f"
done
```

## Strategy F3: Read a .docx file
```bash
textutil -convert txt -stdout "$FILE"
```

## Known document patterns
- `ADR-XXXX-kebab-title.docx` (Architecture Decision Records)
- `SAD-*.docx` (Solution Architecture Documents)
- `SIP-*.docx` (Security Improvement Plans)
- Tech briefs: `<topic>-tech-brief.{docx,md}` pairs
- GenAI policy: `*GenAI Policy*.docx`, `*-genai-standard.md`
- Templates: `ADR_Template.docx`, `Solution-Architecture-Document-Template.docx`

## Citation format
Cite as: `OneDrive/Architecture: <filename>` (e.g. `OneDrive/Architecture: ADR-0003-Data-Warehouse-Platform-Strategy.docx`).
