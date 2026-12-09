import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { shellView } from "../src/audit.js";
import type { AgitEvent } from "../src/format/events.js";
import { shellWrites, tokenize, writesInCommand } from "../src/shellwrites.js";

/** [op, path] pairs (plus `to` for a move) a command is read as writing. */
const w = (cmd: string): string[][] =>
  writesInCommand(shellView(cmd)).writes.map((x) =>
    x.to !== undefined ? [x.op, x.path, x.to] : [x.op, x.path],
  );

describe("tokenize", () => {
  it("keeps quoted text as one word and marks expansions as not literal", () => {
    expect(tokenize(`echo 'a > b' "c;d" e\\ f $HOME "$x" ok`)).toEqual([
      { w: "echo", literal: true },
      { w: "a > b", literal: true },
      { w: "c;d", literal: true },
      { w: "e f", literal: true },
      { w: "$HOME", literal: false },
      { w: "$x", literal: false },
      { w: "ok", literal: true },
    ]);
  });

  it("reads fd numbers, 2>&1 and &> as redirects, not words or separators", () => {
    expect(tokenize("cmd 2>&1 &>log 2>err")).toEqual([
      { w: "cmd", literal: true },
      { op: ">&" },
      { w: "1", literal: true },
      { op: "&>" },
      { w: "log", literal: true },
      { op: ">" },
      { w: "err", literal: true },
    ]);
  });
});

describe("shell writes: what each form must find", () => {
  const cases: [string, string[][]][] = [
    ["echo hi > out.txt", [["write", "out.txt"]]],
    ["echo hi >> log.md", [["append", "log.md"]]],
    ["make 2> build.err", [["write", "build.err"]]],
    ["make &> all.log", [["write", "all.log"]]],
    ["echo x >| forced.txt", [["write", "forced.txt"]]],
    ['cat > "notes with space.md" <<EOF\nbody > not-a-file\nEOF', [["write", "notes with space.md"]]],
    [
      "printf x | tee a.txt b.txt",
      [
        ["write", "a.txt"],
        ["write", "b.txt"],
      ],
    ],
    ["printf x | tee -a log.txt >/dev/null", [["append", "log.txt"]]],
    [
      "sed -i 's/a/b/' src/x.ts src/y.ts",
      [
        ["write", "src/x.ts"],
        ["write", "src/y.ts"],
      ],
    ],
    ["sed -i.bak -e 's/a/b/' -e 's/c/d/' conf.ini", [["write", "conf.ini"]]],
    ["sed -n 1,5p file.txt", []],
    [
      "rm -rf build dist/cache",
      [
        ["delete", "build"],
        ["delete", "dist/cache"],
      ],
    ],
    ["rm -- -weird-name", [["delete", "-weird-name"]]],
    ["mv old.ts new.ts", [["move", "old.ts", "new.ts"]]],
    ["cp -r tmpl/a.json out/a.json", [["write", "out/a.json"]]],
    ["touch .keep", [["write", ".keep"]]],
    ["cd /repo && sed -i 's/x/y/' README.md", [["write", "/repo/README.md"]]],
    ["cd C:/proj/app && echo x > ../out.txt", [["write", "C:/proj/out.txt"]]],
    [
      "cd sub; rm a; cd ..; rm b",
      [
        ["delete", "sub/a"],
        ["delete", "b"],
      ],
    ],
    [
      "bash -c 'echo x > inner.txt && rm gone.txt'",
      [
        ["write", "inner.txt"],
        ["delete", "gone.txt"],
      ],
    ],
    [`wsl -e sh -c "cd /w && touch made"`, [["write", "/w/made"]]],
    ["sudo FOO=1 tee /etc/x.conf < src.conf", [["write", "/etc/x.conf"]]],
    ["git status; echo done > status.txt", [["write", "status.txt"]]],
  ];
  for (const [cmd, want] of cases) {
    it(`finds: ${cmd.split("\n")[0]}`, () => {
      expect(w(cmd)).toEqual(want);
    });
  }
});

describe("shell writes: what each form must leave alone", () => {
  const quiet = [
    "ls -la > /dev/null 2>&1",
    `node -e "const a = 1 > b.x; r.includes(x)"`, // program text, not a redirect (issue #1)
    `python -c 'open("x.txt","w").write("y") if a > b else None'`,
    `grep -n "a > b" src/*.ts`,
    "echo x > $OUT", // not literal
    'echo x > "$dir/out"',
    "echo x > $(mktemp)",
    "rm -rf build/*", // a glob: what it matched is unknown
    "rm ~/.cache/x", // depends on HOME
    "echo hi # > not-written",
    "cat < input.txt",
    "diff <(sort a) <(sort b)",
    "mv onlyone",
    "cp -t dest a b", // -t: the destination is not the last operand
    "git rm tracked.txt", // git's own verb, tracked by git
    "sed 's/a/b/' in.txt",
  ];
  for (const cmd of quiet) {
    it(`quiet: ${cmd}`, () => {
      expect(w(cmd)).toEqual([]);
    });
  }
});

describe("inline programs are counted as unreadable, not read", () => {
  it("python - <<PY, node -e, python -c are opaque; a plain script run is not claimed either way", () => {
    expect(writesInCommand(shellView("python - <<'PY'\nopen('x','w')\nPY")).opaque).toBe(true);
    expect(writesInCommand("node -e 'fs.writeFileSync(1)'").opaque).toBe(true);
    expect(writesInCommand("cd x && python3 -c 'print(1)'").opaque).toBe(true);
    expect(writesInCommand("cat <<EOF\nx\nEOF").opaque).toBe(false);
    expect(writesInCommand("python script.py").opaque).toBe(false);
  });
});

describe("shellWrites", () => {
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

  it("reports each write with its seq and whether the command ran; skips non-shell tools", () => {
    const r = shellWrites([
      ev(1, "tool.call", { toolUseId: "t1", name: "Bash", input: { command: "echo x > a.txt" } }),
      ev(2, "tool.result", { toolUseId: "t1", isError: false, output: "" }),
      ev(3, "tool.call", { toolUseId: "t2", name: "Bash", input: { command: "rm b.txt" } }),
      ev(4, "tool.result", { toolUseId: "t2", isError: true, output: "no such file" }),
      ev(5, "tool.call", { toolUseId: "t3", name: "Write", input: { file_path: "c.txt", content: "x > d" } }),
      ev(6, "tool.call", {
        toolUseId: "t4",
        name: "shell",
        input: { command: ["bash", "-lc", "python - <<PY\nx\nPY"] },
      }),
    ]);
    expect(r.writes.map((x) => [x.seq, x.op, x.path, x.via, x.outcome])).toEqual([
      [1, "write", "a.txt", ">", "ok"],
      [3, "delete", "b.txt", "rm", "error"],
    ]);
    expect(r.opaque).toEqual([6]);
  });
});

describe("shell writes in `agit show` and the Markdown report (CLI)", () => {
  const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
  const CLI = join(ROOT, "dist", "cli.js");
  const DEMO = join(ROOT, "fixtures", "claude-code", "demo.jsonl");
  const agit = (args: string[]): { code: number; out: string } => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 60_000 });
    return { code: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
  };

  it("lists the demo's `sed -i` on src/ratelimit.ts, labelled as inference, apart from structured edits", () => {
    const store = mkdtempSync(join(tmpdir(), "agit-shellw-"));
    expect(agit(["import", DEMO, "--dir", store]).code).toBe(0);

    const show = agit(["show", "demo-ratelimit", "--dir", store]);
    expect(show.code).toBe(0);
    expect(show.out).toMatch(
      /shell\s+~1 path written by shell commands, inferred from their text — not file events/,
    );
    expect(show.out).toMatch(/~ src\/ratelimit\.ts\s+\(seq \d+\)/);

    const md = agit(["export", "demo-ratelimit", "--markdown", "--dir", store]).out;
    const section = md.slice(md.indexOf("## Shell writes (inferred)"));
    expect(md.indexOf("## Shell writes (inferred)")).toBeGreaterThan(md.indexOf("## Files touched"));
    expect(section).toMatch(/\| write \| `src\/ratelimit\.ts` \| \d+ \|/);
    expect(section).toMatch(/> Inferred from the literal text of shell commands .* not hash-verified/);
  });
});
