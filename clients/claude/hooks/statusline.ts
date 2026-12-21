import { isPlainObject, pyStrip, pyTruthy, readStdinJson, runCmd } from "./lib/hook";

const GIT_TIMEOUT_MS = 2000;

function pyRound(value: number): number {
  const floored = Math.floor(value);
  const frac = value - floored;
  if (frac < 0.5) return floored;
  if (frac > 0.5) return floored + 1;
  return Math.abs(floored % 2) === 0 ? floored : floored + 1;
}

function gitBranch(cwd: string): string {
  const stdout = runCmd(["git", "-C", cwd, "branch", "--show-current"], GIT_TIMEOUT_MS);
  return stdout === null ? "" : pyStrip(stdout);
}

function render(data: Record<string, unknown>): string | null {
  const modelObj = isPlainObject(data.model) ? data.model : {};
  const model = pyTruthy(modelObj.display_name) ? String(modelObj.display_name) : "model ?";
  const workspaceObj = isPlainObject(data.workspace) ? data.workspace : {};
  const rawCwd = pyTruthy(workspaceObj.current_dir)
    ? workspaceObj.current_dir
    : pyTruthy(data.cwd)
      ? data.cwd
      : ".";
  const cwd = typeof rawCwd === "string" ? rawCwd : ".";
  const ctxObj = isPlainObject(data.context_window) ? data.context_window : {};
  const used = ctxObj.used_percentage;

  const parts = [`[${model}]`];
  const branch = gitBranch(cwd);
  if (branch) {
    parts.push(branch);
  }
  if (used === null || used === undefined) {
    parts.push("context ?");
  } else if (typeof used === "boolean") {
    parts.push(`${used ? 1 : 0}% context`);
  } else if (typeof used === "number" && Number.isFinite(used)) {
    parts.push(`${pyRound(used)}% context`);
  } else {
    return null;
  }
  return parts.join(" | ");
}

try {
  const data = await readStdinJson();
  if (data) {
    const line = render(data);
    if (line !== null) {
      process.stdout.write(`${line}\n`);
    }
  }
} catch {
  // Invalid input exits 0 silently.
}
