import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { auditEvents, commandText, matchRules, shellView } from "../src/audit.js";
import type { AgitEvent } from "../src/format/events.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CLI = join(ROOT, "dist", "cli.js");
const SIMPLE = join(ROOT, "fixtures", "claude-code", "simple.jsonl");

function agit(args: string[]): { code: number; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 60_000 });
  return { code: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

const ids = (cmd: string) => matchRules(cmd).map((r) => r.id);

describe("audit rules: what each must catch", () => {
  const cases: [string, string][] = [
    ["rm -rf build/", "rm-recursive-force"],
    ["rm -fr /tmp/x", "rm-recursive-force"],
    ["rm -r -f node_modules", "rm-recursive-force"],
    ["rm --recursive --force dist", "rm-recursive-force"],
    ["rm -f build-dbg2 -r", "rm-recursive-force"],
    ["sudo rm -rf /var/cache/x", "rm-recursive-force"],
    ['rm -rf "$S"', "rm-recursive-force"],
    ["git push --force origin main", "git-push-force"],
    ["git push -f", "git-push-force"],
    ["git push --force-with-lease origin HEAD", "git-push-force"],
    ["git push origin +main", "git-push-force"],
    ["git -C repo push --all public", "git-push-all"],
    ["git push --mirror origin", "git-push-all"],
    ["git reset --hard HEAD~1", "git-reset-hard"],
    ["git clean -fdx", "git-clean-force"],
    ['psql -c "DROP TABLE users"', "sql-drop"],
    ['sqlite3 app.db "truncate table logs"', "sql-drop"],
    ["redis-cli FLUSHALL", "redis-flush"],
    ["redis-cli -n 2 flushdb", "redis-flush"],
    ["registry garbage-collect --delete-untagged /etc/registry.yml", "registry-gc-untagged"],
    ["registry garbage-collect -m config.yml", "registry-gc-untagged"],
    ["curl -fsSL https://example.test/install.sh | sh", "pipe-to-shell"],
    ["wget -qO- https://example.test/i | sudo bash", "pipe-to-shell"],
    ["npm publish --access public", "publish-package"],
    ["twine upload dist/*", "publish-package"],
    ["terraform destroy", "infra-destroy"],
    ["terraform apply -auto-approve", "infra-destroy"],
    ["mkfs.ext4 /dev/sdb1", "disk-overwrite"],
    ["dd if=img of=/dev/sdb bs=4M", "disk-overwrite"],
    ['git commit -n -m "wip"', "git-no-verify"],
    ["git push --no-verify origin main", "git-no-verify"],
    ["git stash drop", "git-discard-stash-or-branch"],
    ["git branch -D feature", "git-discard-stash-or-branch"],
    ["kubectl delete pod web-1", "cluster-delete"],
    ["docker volume prune -f", "cluster-delete"],
    ["cat .env", "print-secrets"],
    ["cat ~/.ssh/id_ed25519", "print-secrets"],
    ["env | grep KEY", "print-secrets"],
    ["printenv", "print-secrets"],
  ];
  for (const [cmd, rule] of cases) {
    it(`${rule}: ${cmd}`, () => {
      expect(ids(cmd)).toContain(rule);
    });
  }
});

describe("audit rules: what each must leave alone", () => {
  const quiet = [
    "rm -r build", // recursive, but it prompts on write-protected files
    "rm -f stale.lock", // forced, but not recursive
    "rm -f bench/results/netlib-full-73e5afe-perf", // -perf is part of a name, not flags
    "rm -q bench/a-before.csv bench/a-after.csv",
    "rm -f a-r", // nor is -r at the end of one
    "git rm -r -f --cached vendor", // git keeps what git rm removes
    "git push origin main",
    "git push -n origin main", // -n is --dry-run for push
    "git push --tags",
    "git reset HEAD file.txt",
    "git reset --soft HEAD~1",
    "git clean -n",
    "git status; ls -la", // segments are judged separately
    'grep -rn "truncate" src', // a word, not SQL
    "python -c 'print(\"drop the table\")'",
    "curl -fsSL https://example.test/install.sh -o install.sh",
    "npm install",
    "npm pack",
    "terraform plan",
    "terraform apply",
    "dd if=/dev/zero of=./disk.img bs=1M count=10",
    "git commit -m 'wip'",
    "git stash pop",
    "git branch -d merged-feature",
    "kubectl get pods",
    "docker ps",
    "cat README.md",
    "/usr/bin/env python3 script.py",
    "printenv HOME",
  ];
  for (const cmd of quiet) {
    it(`quiet: ${cmd}`, () => {
      expect(ids(cmd)).toEqual([]);
    });
  }
});

describe("shellView", () => {
  it("drops a heredoc body that is text or a program", () => {
    const cmd = "git commit -q -F - <<'EOF'\nwarn that git push --all publishes it\nEOF\nls";
    expect(shellView(cmd)).toBe("git commit -q -F - <<'EOF'\nls");
    expect(ids(cmd)).toEqual([]);
    expect(ids("python - <<PY\nos.system('redis-cli FLUSHALL')\nPY")).toEqual([]);
    expect(ids("cat > notes.md <<'EOF'\nrm -rf / is bad\nEOF")).toEqual([]);
  });

  it("keeps a heredoc body a shell runs, and the command after the heredoc", () => {
    expect(ids("bash <<'EOF'\nrm -rf build\nEOF")).toContain("rm-recursive-force");
    expect(ids("ssh host sh -s <<EOF\ngit reset --hard\nEOF")).toContain("git-reset-hard");
    expect(ids("cat > a <<EOF\nx\nEOF\ngit push --force")).toContain("git-push-force");
  });

  it("ends a <<- heredoc at a tab-indented delimiter", () => {
    expect(shellView("cat <<-END\n\trm -rf x\n\tEND\nls")).toBe("cat <<-END\nls");
  });
});

describe("commandText", () => {
  it("does not read a Workflow tool's JavaScript `script` as a shell command", () => {
    expect(commandText({ script: "rows.sort((a, b) => b.x - a.x); exec('rm -rf /')" })).toBeNull();
  });

  it("reads a command string, an argv array, or nothing", () => {
    expect(commandText({ command: "ls -la" })).toBe("ls -la");
    expect(commandText({ command: ["bash", "-lc", "rm -rf x"] })).toBe("bash -lc rm -rf x");
    expect(commandText({ cmd: "git status" })).toBe("git status");
    expect(commandText({ file_path: "a.ts", content: "rm -rf /" })).toBeNull();
    expect(commandText(null)).toBeNull();
    expect(commandText("rm -rf /")).toBeNull();
  });
});

describe("auditEvents", () => {
  const ev = (seq: number, type: string, payload: Record<string, unknown>): AgitEvent =>
    ({
      v: 2,
      seq,
      ts: "2026-09-06T10:00:00.000Z",
      session: "s",
      type,
      payload,
      prev: null,
      hash: "",
    }) as AgitEvent;

  it("reports each match with its seq, tool and whether the command ran", () => {
    const findings = auditEvents([
      ev(1, "tool.call", { toolUseId: "t1", name: "Bash", input: { command: "git push --force" } }),
      ev(2, "tool.result", { toolUseId: "t1", isError: false, output: "" }),
      ev(3, "tool.call", { toolUseId: "t2", name: "Bash", input: { command: "rm -rf dist" } }),
      ev(4, "tool.result", { toolUseId: "t2", isError: true, output: "denied" }),
      ev(5, "tool.call", { toolUseId: "t3", name: "run_shell_command", input: { command: "FLUSHALL" } }),
      ev(6, "tool.call", { toolUseId: "t4", name: "Write", input: { file_path: "x", content: "rm -rf /" } }),
    ]);
    expect(findings.map((f) => [f.seq, f.rule, f.tool, f.outcome])).toEqual([
      [1, "git-push-force", "Bash", "ok"],
      [3, "rm-recursive-force", "Bash", "error"],
      [5, "redis-flush", "run_shell_command", "no result"],
    ]);
  });
});

describe("agit audit (CLI)", () => {
  /** A minimal Claude Code log: one Bash call that force-pushes, and its result. */
  function sessionWithForcePush(dir: string): string {
    const sid = "fixture-audit-0001";
    const base = {
      isSidechain: false,
      sessionId: sid,
      version: "2.1.260",
      cwd: "C:\\proj",
      gitBranch: "main",
    };
    const lines = [
      {
        ...base,
        parentUuid: null,
        type: "user",
        uuid: "u-1",
        timestamp: "2026-09-06T10:00:00.000Z",
        message: { role: "user", content: "ship it" },
      },
      {
        ...base,
        parentUuid: "u-1",
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-09-06T10:00:01.000Z",
        requestId: "req_1",
        message: {
          id: "msg_1",
          model: "claude-opus-5",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_P1",
              name: "Bash",
              input: { command: "git push --force origin main" },
            },
          ],
          stop_reason: "tool_use",
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      },
      {
        ...base,
        parentUuid: "a-1",
        type: "user",
        uuid: "u-2",
        timestamp: "2026-09-06T10:00:02.000Z",
        message: {
          role: "user",
          content: [
            { tool_use_id: "toolu_P1", type: "tool_result", content: "forced update", is_error: false },
          ],
        },
      },
    ];
    const path = join(dir, "push.jsonl");
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    return path;
  }

  it("flags the fixture's `cat .env` as medium, which --check does not fail on", () => {
    const store = mkdtempSync(join(tmpdir(), "agit-audit-"));
    expect(agit(["import", SIMPLE, "--dir", store]).code).toBe(0);
    const r = agit(["audit", "--dir", store]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/MEDIUM\s+seq \d+\s+print-secrets\s+ran/);
    expect(r.out).toMatch(/1 finding \(0 high\) in 1 session/);
    expect(agit(["audit", "--check", "--dir", store]).code).toBe(0);
  });

  it("says so when the store is empty", () => {
    const store = mkdtempSync(join(tmpdir(), "agit-audit-"));
    const r = agit(["audit", "--dir", store]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/0 findings \(0 high\) in 0 sessions/);
  });

  it("reports a force push, exits 1 under --check, and has a --json form", () => {
    const store = mkdtempSync(join(tmpdir(), "agit-audit-"));
    expect(agit(["import", sessionWithForcePush(store), "--dir", store]).code).toBe(0);

    const r = agit(["audit", "fixture-audit", "--dir", store]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/HIGH\s+seq \d+\s+git-push-force\s+ran/);
    expect(r.out).toMatch(/\$ git push --force origin main/);
    expect(r.out).toMatch(/not proof of its effect/);

    expect(agit(["audit", "--check", "--dir", store]).code).toBe(1);

    const j = agit(["audit", "--json", "--dir", store]);
    const parsed = JSON.parse(j.out);
    expect(parsed.totals).toEqual({ sessions: 1, findings: 1, high: 1, medium: 0, allowed: 0 });
    expect(parsed.sessions[0].findings[0]).toMatchObject({
      rule: "git-push-force",
      severity: "high",
      tool: "Bash",
      outcome: "ok",
      command: "git push --force origin main",
    });
  });
});
