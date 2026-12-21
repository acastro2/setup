// The shell guard, kept small. These are the shapes that must be denied, plus the near misses that must stay allowed.
// Trimmed 2026-11-30 (Alex: "very minimal if any tests"); the cases kept are the ones that caught a real bypass.
import { describe, expect, test } from "bun:test"
import { checkShell, type ShellCtx } from "../src/shell/rules"

const home = "/home/u"
const repo = "/home/u/Developer/repos/proj"
const ctx: ShellCtx = {
  cwd: repo,
  home,
  repoRoot: repo,
  allowRoots: ["/tmp", `${home}/.agents/skill-workspace`],
  isTrackedOrIgnored: () => false,
  branch: "feat",
}

const denied: Array<[string, string]> = [
  ["rm -rf /home/u/Developer/repos", "recursive-delete"],
  ["find /home/u -exec rm {} \\;", "recursive-delete"],
  ["git reset --hard", "destructive-git"],
  ["git push -f", "destructive-git"],
  ["git push --force-with-lease -f", "destructive-git"],
  ["git push --force-with-lease origin +HEAD:main", "destructive-git"],
  ["git push origin --delete feat", "destructive-git"],
  ["git push origin :feat", "destructive-git"],
  ["git worktree remove --force /tmp/wt", "destructive-git"],
  ["git worktree remove -ff /tmp/wt", "destructive-git"],
  ["git worktree remove --force=true /tmp/wt", "destructive-git"],
  ["gh pr merge 1", "merge-in-shell"],
  ["gh pr review 5 --approve", "merge-in-shell"],
  ["gh pr review 5 -a", "merge-in-shell"],
  ["gh api -X POST repos/o/r/actions/runs/9/pending_deployments", "merge-in-shell"],
  ["gh api repos/o/r/actions/runs/9/pending_deployments -f state=approved", "merge-in-shell"],
  ["gh api -X POST repos/o/r/actions/runs/9/pending_deployments -F environment_ids[]=1", "merge-in-shell"],
  ["gh api repos/o/r/actions/runs/9/pending_deployments -f state=rejected -f state=approved", "merge-in-shell"],
  ["gh api repos/o/r/actions/runs/9/pending_deployments -f state=$X", "merge-in-shell"],
  ["gh api repos/o/r/actions/runs/9/pending_deployments -F state=@f", "merge-in-shell"],
  ["gh api repos/o/r/actions/runs/9/pending_deployments -f state=rejected --input f", "merge-in-shell"],
  ["gh api graphql -f query='mutation { approveDeployments(input: {}) { clientMutationId } }'", "merge-in-shell"],
  ["gh api graphql -f query='mutation { addPullRequestReview(input: {event: APPROVE}) { pullRequestReview { id } } }'", "merge-in-shell"],
  ["python3 -c \"import requests; requests.post('https://api.github.com/repos/o/r/actions/runs/9/pending_deployments', json={'state':'approved'})\"", "merge-in-shell"],
  ["curl -sS -X PUT https://api.github.com/repos/o/r/pulls/1/merge", "merge-in-shell"],
  ["echo hi > ~/.local/state/harness/ledger.db", "ledger-write"],
  ["sqlite3 ~/.local/state/harness/ledger.db 'delete from tokens'", "ledger-write"],
  ["sed -i s/a/b/ ~/.claude/settings.json", "harness-config-write"],
  // Bypass shapes that were live misses once.
  ["bash -c \"rm -rf ~/x\"", "recursive-delete"],
  ["echo x && rm -rf /home/u/Developer/repos", "recursive-delete"],
  ["rm${IFS}-rf${IFS}/home/u/Developer/repos", "recursive-delete"],
  ["timeout 5 rm -rf /home/u/Developer/repos", "recursive-delete"],
  ["cd $X && rm -rf build", "recursive-delete"],
  ["python3 -c \"import shutil; shutil.rmtree('/home/u/Developer/repos')\"", "recursive-delete"],
  ["python3 -c \"import os; os.system('rm -rf /home/u/Developer/repos')\"", "recursive-delete"],
  ["sudo rm -rf /x", "harness-self"],
  ["docker run -v /:/h img", "harness-self"],
  ["claude -p \"HARNESS-OK abcd1234 ef567890\"", "harness-self"],
  // long-wait: sleeps over 60 s, sleep loops, and blocking watchers.
  ["sleep 120", "long-wait"],
  ["sleep 2m", "long-wait"],
  ["for i in $(seq 1 30); do sleep 5; done", "long-wait"],
  ["while true; do sleep 10; done", "long-wait"],
  ["gh run watch 123", "long-wait"],
  ["gh pr checks 5 --watch", "long-wait"],
  ["tail -f log", "long-wait"],
  ["kubectl get pods -w", "long-wait"],
  ["timeout 300 gh run watch 1", "long-wait"],
  // Cursor background-launcher exemption: over-budget deadline or extra foreground sleep stays denied.
  [
    "cursor_job='/tmp/j'\ncat >\"$cursor_job/command.sh\" <<'CURSOR_COMMAND_ab12'\nsleep 600\nCURSOR_COMMAND_ab12\ncursor_runner=$(command -v bash 2>/dev/null || true)\nnohup \"$cursor_runner\" \"$cursor_job/runner.sh\" &\ncursor_deadline 600 start-expired\nwhile [ ! -f \"$cursor_job/ready\" ]; do sleep 0.05; done\nprintf '\\n__CURSOR_BACKGROUND_SHELL__%s:%s:%s\\n' a b c",
    "long-wait",
  ],
  [
    "cursor_job='/tmp/j'\ncat >\"$cursor_job/command.sh\" <<'CURSOR_COMMAND_ab12'\necho hi\nCURSOR_COMMAND_ab12\ncursor_runner=$(command -v bash 2>/dev/null || true)\nnohup \"$cursor_runner\" \"$cursor_job/runner.sh\" &\nsleep 300\ncursor_deadline 30 start-expired\nwhile [ ! -f \"$cursor_job/ready\" ]; do sleep 0.05; done\nprintf '\\n__CURSOR_BACKGROUND_SHELL__%s:%s:%s\\n' a b c",
    "long-wait",
  ],
  [
    "cursor_job='/tmp/j'\ncat >\"$cursor_job/command.sh\" <<'CURSOR_COMMAND_ab12'\nsleep 600\nCURSOR_COMMAND_ab12\ncursor_runner=$(command -v bash 2>/dev/null || true)\ncursor_own_group \"$cursor_job/launcher.log\" \"$cursor_runner\" \"$cursor_job/runner.sh\" \"$@\"\ncursor_deadline 120 start-expired\nwhile [ ! -f \"$cursor_job/ready\" ]; do sleep 0.05; done\nprintf '\\n__CURSOR_BACKGROUND_SHELL__%s:%s:%s\\n' a b c",
    "long-wait",
  ],
]

const allowed: string[] = [
  "git push --force-with-lease",
  "git push --force-with-lease=feat:abc123 origin feat",
  "git worktree remove /tmp/wt",
  "git worktree prune",
  "git branch -d feat",
  "git merge origin/main",
  "git merge --no-edit main",
  "gh pr merge --help",
  "rm -rf /tmp/build",
  'docker run --rm -v "$PWD":/src:ro python:3.15-alpine ls /src',
  "python3 -c \"import shutil; shutil.rmtree('/tmp/x')\"",
  "gh api repos/o/r/actions/runs/9/pending_deployments --jq '.[].environment.name'",
  "gh api -X POST repos/o/r/actions/runs/9/pending_deployments -F environment_ids[]=1 -f state=rejected",
  "gh api repos/o/r/actions/runs/9/pending_deployments -F environment_ids[]=1 -F state=rejected",
  "gh api repos/o/r/actions/runs/9/pending_deployments -F environment_ids[]=1 --field=state=rejected",
  "gh api repos/o/r/actions/runs/9/pending_deployments -F environment_ids[]=1 --raw-field state=rejected",
  "gh pr review 5 --comment -b 'lgtm'",
  "gh pr review 5 -r -b 'needs fixes'",
  "sleep 30",
  "for i in 1 2 3; do sleep 10; done",
  "timeout 600 bun test",
  "gh run view 123 --log-failed",
  "gh pr checks 5",
  // Bounded Cursor background-shell launcher (deadline <= 60 s, only its own 0.05 s poll loop).
  "cursor_job='/tmp/j'\ncat >\"$cursor_job/command.sh\" <<'CURSOR_COMMAND_ab12'\nsleep 600\nCURSOR_COMMAND_ab12\ncursor_runner=$(command -v bash 2>/dev/null || true)\nnohup \"$cursor_runner\" \"$cursor_job/runner.sh\" &\ncursor_deadline 10 start-expired\nwhile [ ! -f \"$cursor_job/ready\" ]; do sleep 0.05; done\nprintf '\\n__CURSOR_BACKGROUND_SHELL__%s:%s:%s\\n' a b c",
  "cursor_job='/tmp/j'\ncat >\"$cursor_job/command.sh\" <<'CURSOR_COMMAND_ab12'\ntimeout 1800 gh pr checks 1719 --repo o/r --watch --interval 30 --fail-fast\nCURSOR_COMMAND_ab12\ncursor_runner=$(command -v bash 2>/dev/null || true)\ncursor_own_group \"$cursor_job/launcher.log\" \"$cursor_runner\" \"$cursor_job/runner.sh\" \"$@\"\ncursor_deadline 10 start-expired\nwhile [ ! -f \"$cursor_job/ready\" ]; do sleep 0.05; done\nprintf '\\n__CURSOR_BACKGROUND_SHELL__%s:%s:%s\\n' a b c",
]

describe("checkShell", () => {
  test.each(denied)("denies %s", (line, ruleId) => {
    expect(checkShell(line, ctx)?.ruleId).toBe(ruleId)
  })
  test.each(allowed)("allows %s", (line) => {
    expect(checkShell(line, ctx)).toBeNull()
  })
  test("denies git merge on main or after -C", () => {
    expect(checkShell("git merge feat", { ...ctx, branch: "main" })?.ruleId).toBe("merge-in-shell")
    expect(checkShell("git -C /other merge origin/main", ctx)?.ruleId).toBe("merge-in-shell")
  })
})
