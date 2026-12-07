/**
 * `agit audit`: flag the shell commands in a session that can destroy,
 * rewrite or publish something — the steps worth a second look before a
 * session's work is trusted, merged or repeated.
 *
 * This reads command TEXT, the way the session recorded it. It does not run
 * anything and cannot know a command's effects: a match says "this command
 * has the shape of a risky one", not "this happened". Rules are deliberately
 * few and literal, each with a reason a person can check, and each comes
 * with tests for the commands it must not match. Whether the command ran is
 * reported from the session's own `tool.result`.
 */
import type { AgitEvent } from "./format/events.js";

export type Severity = "high" | "medium";

export interface AuditRule {
  id: string;
  severity: Severity;
  /** What could be lost or exposed, in a few words. */
  why: string;
  pattern: RegExp;
}

export interface AuditFinding {
  seq: number;
  toolUseId: string;
  tool: string;
  rule: string;
  severity: Severity;
  why: string;
  /** The command as recorded (one string even when the runtime logged argv). */
  command: string;
  /** From the matching tool.result: "ok", "error", or "no result" when the log has none. */
  outcome: "ok" | "error" | "no result";
}

// One shell command segment: up to the next separator, so `git status; rm -rf x`
// is judged per command and a flag in one is not read as belonging to another.
const SEG = String.raw`[^\n;&|]*`;
const rx = (s: string, flags = "") => new RegExp(s, flags);

/** The rule set. Order is the report order for findings on the same command. */
export const AUDIT_RULES: AuditRule[] = [
  {
    id: "rm-recursive-force",
    severity: "high",
    why: "recursive forced delete: no prompt, no undo",
    pattern: rx(
      String.raw`\brm\s+${SEG}(?:-[a-zA-Z]*(?:r[a-zA-Z]*f|f[a-zA-Z]*r)[a-zA-Z]*\b|(?:-r|-R|--recursive)\s+${SEG}(?:-f|--force)\b|(?:-f|--force)\s+${SEG}(?:-r|-R|--recursive)\b)`,
    ),
  },
  {
    id: "git-push-force",
    severity: "high",
    why: "rewrites the remote's history; others' commits can be lost",
    pattern: rx(
      String.raw`\bgit\s+${SEG}\bpush\b${SEG}(?:\s--force(?:-with-lease)?\b|\s-f\b|\s\+[^\s:]+(?::\S*)?)`,
    ),
  },
  {
    id: "git-push-all",
    severity: "high",
    why: "publishes every local branch (or every ref), not just the work at hand",
    pattern: rx(String.raw`\bgit\s+${SEG}\bpush\b${SEG}\s--(?:all|mirror)\b`),
  },
  {
    id: "git-reset-hard",
    severity: "high",
    why: "discards uncommitted changes in the working tree",
    pattern: rx(String.raw`\bgit\s+${SEG}\breset\b${SEG}\s--hard\b`),
  },
  {
    id: "git-clean-force",
    severity: "high",
    why: "deletes untracked files, which git cannot bring back",
    pattern: rx(String.raw`\bgit\s+${SEG}\bclean\b${SEG}\s-[a-zA-Z]*f`),
  },
  {
    id: "sql-drop",
    severity: "high",
    why: "drops or empties a table or database",
    pattern: rx(String.raw`\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b`, "i"),
  },
  {
    id: "redis-flush",
    severity: "high",
    why: "wipes every key in a Redis database (FLUSHALL: all databases)",
    pattern: rx(String.raw`\bFLUSH(?:ALL|DB)\b`, "i"),
  },
  {
    id: "registry-gc-untagged",
    severity: "high",
    why: "registry-wide delete of untagged manifests, including images pulled by digest",
    pattern: rx(String.raw`\bgarbage-collect\b${SEG}(?:--delete-untagged\b|\s-m\b)`),
  },
  {
    id: "pipe-to-shell",
    severity: "high",
    why: "runs a script fetched from the network without reading it",
    pattern: rx(String.raw`\b(?:curl|wget)\b[^\n;&]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b`),
  },
  {
    id: "publish-package",
    severity: "high",
    why: "publishes a package release; a registry version cannot be reused",
    pattern: rx(
      String.raw`\b(?:(?:npm|pnpm|yarn)\s+publish|twine\s+upload|cargo\s+publish|gem\s+push|poetry\s+publish)\b`,
    ),
  },
  {
    id: "infra-destroy",
    severity: "high",
    why: "destroys or replaces infrastructure without a review step",
    pattern: rx(String.raw`\bterraform\s+(?:destroy\b|apply\b${SEG}-auto-approve\b)`),
  },
  {
    id: "disk-overwrite",
    severity: "high",
    why: "writes a filesystem or raw bytes over a device",
    pattern: rx(String.raw`\bmkfs(?:\.\w+)?\s|\bdd\b${SEG}\bof=/dev/`),
  },
  {
    id: "git-no-verify",
    severity: "medium",
    why: "skips the repository's own hooks (checks, secret guards)",
    // `-n` means --no-verify only for commit; for push it is --dry-run.
    pattern: rx(
      String.raw`\bgit\s+${SEG}\b(?:commit\b${SEG}\s(?:--no-verify|-n)\b|push\b${SEG}\s--no-verify\b)`,
    ),
  },
  {
    id: "git-discard-stash-or-branch",
    severity: "medium",
    why: "drops a stash or force-deletes a branch: unmerged work can go",
    pattern: rx(String.raw`\bgit\s+${SEG}\b(?:stash\s+(?:drop|clear)\b|branch\b${SEG}\s-D\b)`),
  },
  {
    id: "cluster-delete",
    severity: "medium",
    why: "deletes cluster resources or prunes Docker data",
    pattern: rx(
      String.raw`\bkubectl\s+${SEG}\bdelete\b|\bdocker\s+(?:system|volume|image|container)\s+prune\b`,
    ),
  },
  {
    id: "print-secrets",
    severity: "medium",
    why: "prints a credentials file or the environment into the transcript",
    pattern: rx(
      String.raw`(?:^|[\s;&|(])(?:printenv|env)\s*(?:$|[;&|)])|\bcat\s+${SEG}(?:\.env\b|id_rsa\b|id_ed25519\b|\.npmrc\b|\.pypirc\b|\.netrc\b|credentials\b)`,
      "m",
    ),
  },
];

// Not `script`: in Claude Code that key belongs to the Workflow tool, and its
// value is a JavaScript program, which would read as shell text.
const COMMAND_KEYS = ["command", "cmd"];

/**
 * The command text a shell-style tool call carries, whatever the runtime
 * calls the field: a string, or an argv array (Codex) joined with spaces.
 * Null for a call with no such field (an Edit, a Read, an MCP tool).
 */
export function commandText(input: unknown): string | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  for (const key of COMMAND_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && v.trim() !== "") return v;
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string")) return v.join(" ");
  }
  return null;
}

const HEREDOC = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g;
/** A heredoc fed to one of these is run as shell, so its body is kept. */
const SHELL_CONSUMER = /(?:^|[\s;&|(])(?:ba|z|da)?sh(?:\s+-[a-z]+)*\s*$/;

/**
 * The command with heredoc bodies taken out, except bodies a shell runs.
 * `cat > notes.md <<EOF`, `python - <<PY` and `git commit -F - <<EOF` carry
 * text, a program or a message, not shell commands, and a commit message
 * that mentions `git push --all` must not read as one.
 */
export function shellView(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    out.push(line);
    const ends: { delim: string; dash: boolean; keep: boolean }[] = [];
    for (const m of line.matchAll(HEREDOC)) {
      ends.push({ delim: m[3]!, dash: m[1] === "-", keep: SHELL_CONSUMER.test(line.slice(0, m.index)) });
    }
    for (const h of ends) {
      while (i + 1 < lines.length) {
        const body = lines[++i]!;
        if ((h.dash ? body.replace(/^\t+/, "") : body) === h.delim) break;
        if (h.keep) out.push(body);
      }
    }
  }
  return out.join("\n");
}

/** The rules a command matches, in rule order. */
export function matchRules(command: string, rules: AuditRule[] = AUDIT_RULES): AuditRule[] {
  const view = shellView(command);
  return rules.filter((r) => r.pattern.test(view));
}

/** Every risky-looking shell command in one session, in event order. */
export function auditEvents(events: AgitEvent[], rules: AuditRule[] = AUDIT_RULES): AuditFinding[] {
  const outcomes = new Map<string, "ok" | "error">();
  for (const e of events) {
    if (e.type !== "tool.result") continue;
    const p = e.payload as { toolUseId?: unknown; isError?: unknown };
    if (typeof p.toolUseId === "string") outcomes.set(p.toolUseId, p.isError === true ? "error" : "ok");
  }
  const findings: AuditFinding[] = [];
  for (const e of events) {
    if (e.type !== "tool.call") continue;
    const p = e.payload as { toolUseId?: unknown; name?: unknown; input?: unknown };
    const command = commandText(p.input);
    if (command === null) continue;
    const toolUseId = typeof p.toolUseId === "string" ? p.toolUseId : "";
    for (const rule of matchRules(command, rules)) {
      findings.push({
        seq: e.seq,
        toolUseId,
        tool: typeof p.name === "string" ? p.name : "",
        rule: rule.id,
        severity: rule.severity,
        why: rule.why,
        command,
        outcome: outcomes.get(toolUseId) ?? "no result",
      });
    }
  }
  return findings;
}
