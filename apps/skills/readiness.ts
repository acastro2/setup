/** Prerequisites for skill validation: the app-local YAML parser and manifest-built skills. */
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const YAML_INSTALL = "bun install --cwd apps/skills --frozen-lockfile --ignore-scripts";
const SKILLS_BUILD = "bun scripts/skills_build.ts";
const APP_ROOT = path.resolve(import.meta.dir);
const REPO_ROOT = path.resolve(APP_ROOT, "../..");

export type YamlModule = typeof import("yaml");
export type PathKind = "file" | "directory" | "symlink" | "other";

export interface ReadinessDeps {
  readonly exists: (file: string) => boolean;
  readonly isFile: (file: string) => boolean;
  readonly kind?: (file: string) => PathKind | null;
  readonly readFile: (file: string) => string;
  readonly loadYaml: (file: string) => YamlModule;
}

const require = createRequire(import.meta.url);

function pathKind(file: string): PathKind | null {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) return "symlink";
    if (stat.isDirectory()) return "directory";
    if (stat.isFile()) return "file";
    return "other";
  } catch {
    return null;
  }
}

const DEFAULT_DEPS: ReadinessDeps = {
  exists: existsSync,
  isFile: (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  },
  kind: pathKind,
  readFile: (file) => readFileSync(file, "utf8"),
  loadYaml: (file) => require(file) as YamlModule,
};

function kindOf(file: string, deps: ReadinessDeps): PathKind | null {
  if (deps.kind !== undefined) return deps.kind(file);
  if (!deps.exists(file)) return null;
  return deps.isFile(file) ? "file" : "directory";
}

export function loadYaml(deps: ReadinessDeps = DEFAULT_DEPS): YamlModule {
  const entry = path.join(APP_ROOT, "node_modules", "yaml");
  if (!deps.isFile(path.join(entry, "package.json"))) {
    throw new Error(`apps/skills dependency "yaml" is not installed at ${entry}; run: ${YAML_INSTALL}`);
  }
  try {
    const pin = JSON.parse(deps.readFile(path.join(APP_ROOT, "package.json"))).dependencies.yaml;
    const installed = JSON.parse(deps.readFile(path.join(entry, "package.json")));
    if (installed.name !== "yaml" || typeof pin !== "string" || installed.version !== pin) {
      throw new Error(`expected yaml@${pin}, found ${installed.name}@${installed.version}`);
    }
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

export function builtSkillFiles(root: string, deps: ReadinessDeps = DEFAULT_DEPS): string[] {
  const names = manifestSkills(root, deps);
  const buildRoot = path.join(root, ".build");
  const buildKind = kindOf(buildRoot, deps);
  // A symlinked build root can point outside the checkout.
  if (buildKind !== null && buildKind !== "directory") {
    throw new Error(`malformed skill build root ${buildRoot}: expected a real directory, found ${buildKind}; remove it and run: ${SKILLS_BUILD}`);
  }
  if (names.length === 0) return [];
  if (buildKind === null) {
    throw new Error(`missing ${names.length} manifest-built skill(s) in ${buildRoot}: ${names.join(", ")}; run: ${SKILLS_BUILD}`);
  }
  const missing: string[] = [];
  const files: string[] = [];
  for (const name of names) {
    const dir = path.join(buildRoot, name);
    const dirKind = kindOf(dir, deps);
    if (dirKind === null) {
      missing.push(name);
      continue;
    }
    if (dirKind !== "directory") {
      throw new Error(`malformed built skill directory ${dir}: expected a real directory, found ${dirKind}; remove it and run: ${SKILLS_BUILD}`);
    }
    const file = path.join(dir, "SKILL.md");
    const fileKind = kindOf(file, deps);
    if (fileKind === null) {
      missing.push(name);
      continue;
    }
    if (fileKind !== "file") {
      throw new Error(`malformed built skill file ${file}: expected a real file, found ${fileKind}; remove it and run: ${SKILLS_BUILD}`);
    }
    files.push(file);
  }
  if (missing.length > 0) {
    throw new Error(`missing ${missing.length} manifest-built skill(s) in ${buildRoot}: ${missing.join(", ")}; run: ${SKILLS_BUILD}`);
  }
  return files;
}
