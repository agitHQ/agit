/**
 * Shell writes, inferred: the files a session's shell commands wrote,
 * appended to, deleted or moved, read from the literal command text.
 *
 * This is the read-time answer to the SPEC §5.7 blind spot (issue #1): no new
 * event type and no hashes, nothing stored, so nothing a consumer could
 * mistake for a verified edit. It is computed on demand and labelled as
 * inference everywhere it is shown.
 *
 * Conservative by construction. Commands are tokenized with shell quoting, so
 * `node -e "a > b.x"` is one argument, not a redirect to `b.x`. Only literal
 * targets count: a word with `$`, a backtick, a glob or `~` is skipped, not
 * guessed. Heredoc bodies are dropped (shellView) unless a shell runs them,
 * and a program a command runs inline (`python - <<PY`, `node -e`) is counted
 * as unreadable rather than read: its writes live in its own source.
 */
import { shellView, commandText } from "./audit.js";
import type { AgitEvent } from "./format/events.js";

export type ShellWriteOp = "write" | "append" | "delete" | "move";

export interface ShellWrite {
  seq: number;
  op: ShellWriteOp;
  /** As written, joined onto a literal `cd` earlier in the same command. */
  path: string;
  /** For a move: where it went. */
  to?: string;
  /** The verb or redirect that wrote it: `>`, `>>`, `tee`, `sed -i`, `rm`, ... */
  via: string;
  outcome: "ok" | "error" | "no result";
}

export interface ShellWriteScan {
  writes: ShellWrite[];
  /** Shell commands that ran an inline program whose writes cannot be read from the text. */
  opaque: number[];
}

type Tok = { w: string; literal: boolean } | { op: string };

const SEPARATORS = new Set(["&&", "||", ";", "|", "&", "\n", "(", ")"]);
const NOT_FILES = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "nul", "NUL"]);
const INLINE_PROGRAM = /^(?:python[\d.]*|py|node|deno|bun|ruby|perl|php|Rscript|julia|osascript)$/;
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const WRAPPERS = new Set(["sudo", "command", "time", "nohup", "exec", "builtin", "xargs"]);

/** Split one command line into words and operators, honouring quotes. */
export function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let w = "";
  let inWord = false;
  let literal = true;
  const end = (): void => {
    if (inWord) toks.push({ w, literal });
    w = "";
    inWord = false;
    literal = true;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      const close = j === -1 ? src.length : j;
      w += src.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < src.length && src[j] !== '"'; j++) {
        if (src[j] === "\\" && j + 1 < src.length) {
          w += src[++j];
          continue;
        }
        if (src[j] === "$" || src[j] === "`") literal = false;
        w += src[j];
      }
      inWord = true;
      i = j;
    } else if (c === "\\") {
      if (src[i + 1] === "\n") i++;
      else if (i + 1 < src.length) {
        w += src[++i];
        inWord = true;
      }
    } else if (c === "$" && src[i + 1] === "(") {
      // A command substitution is one opaque word, whatever is inside.
      let depth = 0;
      let j = i + 1;
      for (; j < src.length; j++) {
        if (src[j] === "(") depth++;
        else if (src[j] === ")" && --depth === 0) break;
      }
      w += src.slice(i, j + 1);
      inWord = true;
      literal = false;
      i = j;
    } else if (c === "`") {
      const j = src.indexOf("`", i + 1);
      const close = j === -1 ? src.length : j;
      w += src.slice(i, close + 1);
      inWord = true;
      literal = false;
      i = close;
    } else if (c === "#" && !inWord) {
      // A comment runs to the end of the line; `echo x # > y` writes nothing.
      const j = src.indexOf("\n", i);
      i = (j === -1 ? src.length : j) - 1;
    } else if (c === " " || c === "\t" || c === "\r") {
      end();
    } else if (c === ">" || c === "<" || (c === "&" && src[i + 1] === ">")) {
      // An all-digit word just before `>` is a file descriptor, not an argument.
      if (inWord && /^\d+$/.test(w) && c !== "&") {
        w = "";
        inWord = false;
      }
      end();
      const m = /^(?:&>>?|>\||>>?&?|<<<|<<-?|<&|<)/.exec(src.slice(i))!;
      toks.push({ op: m[0] });
      i += m[0].length - 1;
    } else if (c === "&" || c === "|" || c === ";" || c === "\n" || c === "(" || c === ")") {
      end();
      const two = src.slice(i, i + 2);
      if (two === "&&" || two === "||") {
        toks.push({ op: two });
        i++;
      } else toks.push({ op: c });
    } else {
      if (c === "$" || c === "*" || c === "?" || c === "[" || c === "{" || (c === "~" && !inWord)) {
        literal = false;
      }
      w += c;
      inWord = true;
    }
  }
  end();
  return toks;
}

const isWord = (t: Tok | undefined): t is { w: string; literal: boolean } => t !== undefined && "w" in t;

/** A word that names a file we can report: literal, not an option, not a device. */
function fileArg(t: { w: string; literal: boolean; afterDashDash?: boolean }): string | null {
  const w = t.w;
  if (
    !t.literal ||
    w === "" ||
    (w.startsWith("-") && t.afterDashDash !== true) ||
    w.length > 400 ||
    NOT_FILES.has(w)
  )
    return null;
  if (/[\n\0]/.test(w)) return null;
  return w;
}

function joinCwd(cwd: string | null, p: string): string {
  if (cwd === null || /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(p)) return p;
  const parts = `${cwd.replace(/[\\/]+$/, "")}/${p}`.split(/[\\/]+/);
  const out: string[] = [];
  for (const part of parts) {
    if (part === "." || (part === "" && out.length > 0)) continue;
    if (part === ".." && out.length > 0 && out[out.length - 1] !== "..") out.pop();
    else out.push(part);
  }
  return out.join("/") || ".";
}

/** Writes in one command string (already heredoc-stripped). Recurses into `bash -c '...'`. */
export function writesInCommand(
  src: string,
  depth = 0,
): { writes: Omit<ShellWrite, "seq" | "outcome">[]; opaque: boolean } {
  const toks = tokenize(src);
  const writes: Omit<ShellWrite, "seq" | "outcome">[] = [];
  let opaque = false;
  let cwd: string | null = null;
  const add = (op: ShellWriteOp, path: string, via: string, to?: string): void => {
    writes.push({ op, path: joinCwd(cwd, path), via, ...(to !== undefined ? { to: joinCwd(cwd, to) } : {}) });
  };

  let i = 0;
  while (i < toks.length) {
    // One simple command: words up to the next separator, redirects pulled out.
    const words: { w: string; literal: boolean }[] = [];
    for (; i < toks.length; i++) {
      const t = toks[i]!;
      if ("op" in t) {
        if (SEPARATORS.has(t.op)) break;
        const target = toks[i + 1];
        if (isWord(target)) i++;
        if (t.op.startsWith("<")) {
          // `python - <<PY`: the body was a program (shellView dropped it).
          if (t.op.startsWith("<<") && t.op !== "<<<" && words.some((x) => INLINE_PROGRAM.test(base(x.w)))) {
            opaque = true;
          }
          continue;
        }
        if (t.op.endsWith("&") && isWord(target) && /^\d+$|^-$/.test(target.w)) continue; // 2>&1
        const f = isWord(target) ? fileArg(target) : null;
        if (f !== null) add(t.op.includes(">>") ? "append" : "write", f, t.op);
        continue;
      }
      words.push(t);
    }
    i++;

    // Strip `VAR=x` prefixes and wrappers to find the verb.
    let k = 0;
    while (k < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]!.w) || WRAPPERS.has(words[k]!.w)))
      k++;
    if (k < words.length && words[k]!.w === "env") {
      k++;
      while (
        k < words.length &&
        (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]!.w) || words[k]!.w.startsWith("-"))
      )
        k++;
    }
    let argv = words.slice(k);
    // `wsl [-d distro] -e cmd ...` / `wsl -- cmd ...`: the command is what follows.
    if (argv.length > 0 && base(argv[0]!.w) === "wsl") {
      const at = argv.findIndex((x) => x.w === "-e" || x.w === "--exec" || x.w === "--");
      argv = at >= 0 ? argv.slice(at + 1) : [];
    }
    if (argv.length === 0) continue;
    const verb = base(argv[0]!.w);
    const args = argv.slice(1);
    const operands = (): { w: string; literal: boolean; afterDashDash?: boolean }[] => {
      const out: { w: string; literal: boolean; afterDashDash?: boolean }[] = [];
      let dashdash = false;
      for (const a of args) {
        if (!dashdash && a.w === "--") dashdash = true;
        else if (dashdash) out.push({ ...a, afterDashDash: true });
        else if (!a.w.startsWith("-") || a.w === "-") out.push(a);
      }
      return out;
    };

    if (verb === "cd") {
      const target = args[0];
      cwd =
        target !== undefined && target.literal && !target.w.startsWith("-") ? joinCwd(cwd, target.w) : null;
    } else if (verb === "tee") {
      const append = args.some((a) => a.w === "-a" || a.w === "--append");
      for (const a of operands()) {
        const f = fileArg(a);
        if (f !== null) add(append ? "append" : "write", f, "tee");
      }
    } else if (verb === "sed" || verb === "gsed") {
      const inPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a.w) || a.w.startsWith("--in-place"));
      if (!inPlace) continue;
      let scriptGiven = false;
      const files: { w: string; literal: boolean }[] = [];
      for (let j = 0; j < args.length; j++) {
        const a = args[j]!.w;
        if (a === "-e" || a === "-f" || a === "--expression" || a === "--file") {
          scriptGiven = true;
          j++;
        } else if (a.startsWith("--expression=") || a.startsWith("--file=")) scriptGiven = true;
        else if (a.startsWith("-") && a !== "-") continue;
        else if (!scriptGiven)
          scriptGiven = true; // the first operand is the script
        else files.push(args[j]!);
      }
      for (const a of files) {
        const f = fileArg(a);
        if (f !== null) add("write", f, "sed -i");
      }
    } else if (verb === "rm" || verb === "unlink" || verb === "rmdir") {
      for (const a of operands()) {
        const f = fileArg(a);
        if (f !== null) add("delete", f, verb);
      }
    } else if (verb === "mv" || verb === "cp") {
      const ops = operands();
      if (args.some((a) => a.w === "-t" || a.w.startsWith("--target-directory"))) continue;
      if (ops.length < 2) continue;
      const dest = fileArg(ops[ops.length - 1]!);
      if (dest === null) continue;
      for (const a of ops.slice(0, -1)) {
        const f = fileArg(a);
        if (f === null) continue;
        if (verb === "mv") add("move", f, "mv", dest);
        else add("write", dest, `cp ${f}`);
      }
    } else if (verb === "touch") {
      for (const a of operands()) {
        const f = fileArg(a);
        if (f !== null) add("write", f, "touch");
      }
    } else if (SHELLS.has(verb)) {
      const c = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a.w));
      const body = c >= 0 ? args[c + 1] : undefined;
      if (body !== undefined && depth < 3) {
        const inner = writesInCommand(shellView(body.w), depth + 1);
        writes.push(
          ...inner.writes.map((w) => ({
            ...w,
            path: joinCwd(cwd, w.path),
            ...(w.to !== undefined ? { to: joinCwd(cwd, w.to) } : {}),
          })),
        );
        opaque ||= inner.opaque;
      }
    } else if (
      INLINE_PROGRAM.test(verb) &&
      args.some((a) => a.w === "-c" || a.w === "-e" || a.w === "--eval")
    ) {
      opaque = true;
    }
  }
  return { writes, opaque };
}

function base(w: string): string {
  return w.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
}

/** Every inferred shell write in a session, in event order. */
export function shellWrites(events: AgitEvent[]): ShellWriteScan {
  const outcomes = new Map<string, "ok" | "error">();
  for (const e of events) {
    if (e.type !== "tool.result") continue;
    const p = e.payload as { toolUseId?: unknown; isError?: unknown };
    if (typeof p.toolUseId === "string") outcomes.set(p.toolUseId, p.isError === true ? "error" : "ok");
  }
  const writes: ShellWrite[] = [];
  const opaque: number[] = [];
  for (const e of events) {
    if (e.type !== "tool.call") continue;
    const p = e.payload as { toolUseId?: unknown; input?: unknown };
    // Codex logs argv: `["bash", "-lc", script]` is the script, with its quoting intact.
    const raw = (p.input as { command?: unknown } | null)?.command;
    const command =
      Array.isArray(raw) &&
      raw.length === 3 &&
      raw.every((x) => typeof x === "string") &&
      SHELLS.has(base(raw[0] as string)) &&
      /^-[a-z]*c[a-z]*$/.test(raw[1] as string)
        ? (raw[2] as string)
        : commandText(p.input);
    if (command === null) continue;
    const outcome = (typeof p.toolUseId === "string" ? outcomes.get(p.toolUseId) : undefined) ?? "no result";
    const r = writesInCommand(shellView(command));
    if (r.opaque) opaque.push(e.seq);
    for (const w of r.writes) writes.push({ seq: e.seq, ...w, outcome });
  }
  return { writes, opaque };
}

export interface ShellWrittenPath {
  path: string;
  /** The last thing a shell command did to it: written, appended, deleted, or moved away. */
  last: ShellWriteOp;
  /** Every seq that touched it, in order. */
  seqs: number[];
}

/** One row per path, in path order: what a reader of a report wants. */
export function byPath(writes: ShellWrite[]): ShellWrittenPath[] {
  const m = new Map<string, ShellWrittenPath>();
  const touch = (path: string, op: ShellWriteOp, seq: number): void => {
    const row = m.get(path) ?? { path, last: op, seqs: [] };
    row.last = op;
    if (row.seqs[row.seqs.length - 1] !== seq) row.seqs.push(seq);
    m.set(path, row);
  };
  for (const w of writes) {
    touch(w.path, w.op, w.seq);
    if (w.op === "move" && w.to !== undefined) touch(w.to, "write", w.seq);
  }
  return [...m.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** The caveat every view prints with these: what this is and is not. */
export const SHELL_WRITES_NOTE =
  "inferred from the literal text of shell commands (redirects, tee, sed -i, rm, mv, cp, touch): " +
  "not recorded as file events and not hash-verified; targets built from variables, globs or ~ are skipped";
