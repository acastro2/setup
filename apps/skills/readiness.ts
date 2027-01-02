/** Prerequisites for skill validation: the app-local YAML parser and manifest-built skills. */
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const YAML_INSTALL = "bun install --cwd apps/skills --frozen-lockfile --ignore-scripts";
const SKILLS_BUILD = "bun scripts/skills_build.ts";
const APP_ROOT = path.resolve(import.meta.dir);
const REPO_ROOT = path.resolve(APP_ROOT, "../..");

export type YamlModule = typeof import("yaml");

export interface ReadinessDeps {
  readonly exists: (file: string) => boolean;
  readonly isFile: (file: string) => boolean;
  readonly readFile: (file: string) => string;
  readonly loadYaml: (file: string) => YamlModule;
}

const require = createRequire(import.meta.url);

const DEFAULT_DEPS: ReadinessDeps = {
  exists: existsSync,
  isFile: (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  },
  readFile: (file) => readFileSync(file, "utf8"),
  loadYaml: (file) => require(file) as YamlModule,
};

export function loadYaml(deps: ReadinessDeps = DEFAULT_DEPS): YamlModule {
  const entry = path.join(APP_ROOT, "node_modules", "yaml");
  if (!deps.isFile(path.join(entry, "package.json"))) {
    throw new Error(`apps/skills dependency "yaml" is not installed at ${entry}; run: ${YAML_INSTALL}`);
  }
  try {
    return deps.loadYaml(entry);
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new Error(`cannot load apps/skills dependency "yaml" (${detail}); run: ${YAML_INSTALL}`);
  }
}

function isSkillName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && !name.startsWith(".") && !name.includes("/") && !name.includes("\\");
}

function manifestSkills(root: string, deps: ReadinessDeps): string[] {
  const manifest = path.join(path.dirname(root), "upstreams.json");
  if (!deps.exists(manifest)) {
    const repoCheckout =
      root === path.join(REPO_ROOT, "skills") ||
      deps.exists(path.join(path.dirname(root), "scripts", "skills_build.ts")) ||
      deps.exists(path.join(path.dirname(root), "apps", "skills", "package.json"));
    if (repoCheckout) throw new Error(`missing skill manifest ${manifest}; restore upstreams.json`);
    return [];
  }
  let entries: unknown;
  try {
    entries = JSON.parse(deps.readFile(manifest));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read skill manifest ${manifest}: ${detail}`);
  }
  if (!Array.isArray(entries)) throw new Error(`skill manifest ${manifest} must be a JSON array`);
  const names: string[] = [];
  for (const entry of entries) {
    const name = (entry as { skill?: unknown } | null)?.skill;
    if (!isSkillName(name)) throw new Error(`skill manifest ${manifest} has an invalid skill name: ${JSON.stringify(name)}`);
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

function builtSkillFile(root: string, name: string): string {
  return path.join(root, ".build", name, "SKILL.md");
}

export function builtSkillFiles(root: string, deps: ReadinessDeps = DEFAULT_DEPS): string[] {
  const missing: string[] = [];
  const files: string[] = [];
  for (const name of manifestSkills(root, deps)) {
    const file = builtSkillFile(root, name);
    if (deps.isFile(file)) files.push(file);
    else missing.push(name);
  }
  if (missing.length > 0) {
    const buildRoot = path.join(root, ".build");
    throw new Error(`missing ${missing.length} manifest-built skill(s) in ${buildRoot}: ${missing.join(", ")}; run: ${SKILLS_BUILD}`);
  }
  return files;
}
