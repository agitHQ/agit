import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { scanEntireCheckpoints } from "../src/entire.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const CLI = join(ROOT, "dist", "cli.js");
const SIMPLE = join(ROOT, "fixtures", "claude-code", "simple.jsonl");
const SESSION = "fixture-simple-0001";

function agit(args: string[]): { code: number; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 60_000 });
  return { code: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function haveGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const GIT = haveGit();

let work: string;
let repo: string;
let store: string;

function git(args: string[], env: Record<string, string> = {}, input?: string): string {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    input,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.test",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.test",
      ...env,
    },
  }).trim();
}

/** Commit a tree of {path: content} without touching the work tree; returns the commit. */
function commitTree(files: Record<string, string>): string {
  const index = join(work, `index-${Math.random().toString(36).slice(2)}`);
  for (const [path, content] of Object.entries(files)) {
    const sha = git(["hash-object", "-w", "--stdin"], {}, content);
    git(["update-index", "--add", "--cacheinfo", `100644,${sha},${path}`], { GIT_INDEX_FILE: index });
  }
  const tree = git(["write-tree"], { GIT_INDEX_FILE: index });
  return git(["commit-tree", tree, "-m", "Checkpoint"]);
}

/** One checkpoint's files, as Entire writes them under the checkpoint's directory `dir`. */
function checkpointFiles(
  dir: string,
  id: string,
  transcript: string,
  createdAt: string,
): Record<string, string> {
  const rootMeta = {
    checkpoint_id: id,
    strategy: "manual-commit",
    sessions: [
      {
        metadata: "/0/metadata.json",
        transcript: "/0/full.jsonl",
        compact_transcript: "/0/transcript.jsonl",
        prompt: "/0/prompt.txt",
      },
    ],
  };
  const sessionMeta = { checkpoint_id: id, session_id: SESSION, created_at: createdAt, agent: "Claude Code" };
  return {
    [`${dir}metadata.json`]: JSON.stringify(rootMeta, null, 2),
    [`${dir}0/metadata.json`]: JSON.stringify(sessionMeta, null, 2),
    [`${dir}0/full.jsonl`]: transcript,
    [`${dir}0/prompt.txt`]: "Add a greeting module and print it",
  };
}

function refCheckpoint(id: string, transcript: string, createdAt: string): void {
  const commit = commitTree(checkpointFiles("", id, transcript, createdAt));
  git(["update-ref", `refs/entire/checkpoints/${id.slice(-2)}/${id}`, commit]);
}

const FULL = readFileSync(SIMPLE, "utf8");
/** An earlier checkpoint of the same session: the transcript as it stood a few records in. */
const EARLY = FULL.split("\n").slice(0, 6).join("\n") + "\n";

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "agit-entire-"));
  repo = join(work, "repo");
  store = join(work, "store");
  execFileSync("git", ["init", "-q", repo]);
});

describe.skipIf(!GIT)("agit import --entire", () => {
  it("imports the per-ref checkpoints, oldest first, so a later one extends the session", () => {
    // Ref order (by name) is the reverse of the order the checkpoints were made.
    refCheckpoint("01AAAAAAAAAAAAAAAAAAAAAAZZ", FULL, "2026-09-06T10:05:00Z");
    refCheckpoint("01BBBBBBBBBBBBBBBBBBBBBBAA", EARLY, "2026-09-06T10:01:00Z");

    const scan = scanEntireCheckpoints(repo);
    expect(scan.checkpoints).toBe(2);
    expect(scan.skipped).toEqual([]);
    expect(scan.transcripts.map((t) => t.checkpointId)).toEqual([
      "01BBBBBBBBBBBBBBBBBBBBBBAA",
      "01AAAAAAAAAAAAAAAAAAAAAAZZ",
    ]);
    expect(scan.transcripts[1]!.where).toBe(
      "refs/entire/checkpoints/ZZ/01AAAAAAAAAAAAAAAAAAAAAAZZ:0/full.jsonl",
    );

    const r = agit(["import", "--entire", repo, "--dir", store]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/2 Entire checkpoints, 2 session transcripts/);
    expect(r.out).toMatch(/imported\s+fixture-simple-0001/);
    expect(r.out).toMatch(/updated\s+fixture-simple-0001/);
    expect(r.out).toMatch(/1 imported, 1 updated, 0 unchanged/);
  });

  it("stores the same chain as importing the transcript file directly", () => {
    refCheckpoint("01CCCCCCCCCCCCCCCCCCCCCCCC", FULL, "2026-09-06T10:05:00Z");
    expect(agit(["import", "--entire", repo, "--dir", store]).code).toBe(0);
    const direct = join(work, "direct");
    expect(agit(["import", SIMPLE, "--dir", direct]).code).toBe(0);
    const events = (base: string) =>
      readFileSync(join(base, ".agit", "sessions", SESSION, "events.jsonl"), "utf8");
    expect(events(store)).toBe(events(direct));

    const meta = JSON.parse(readFileSync(join(store, ".agit", "sessions", SESSION, "meta.json"), "utf8"));
    expect(meta.source.path).toBe("refs/entire/checkpoints/CC/01CCCCCCCCCCCCCCCCCCCCCCCC:0/full.jsonl");
    expect(meta.source.bytes).toBe(Buffer.byteLength(FULL, "utf8"));
  });

  it("is a no-op the second time (imports are deterministic)", () => {
    refCheckpoint("01DDDDDDDDDDDDDDDDDDDDDDDD", FULL, "2026-09-06T10:05:00Z");
    expect(agit(["import", "--entire", repo, "--dir", store]).code).toBe(0);
    const again = agit(["import", "--entire", repo, "--dir", store]);
    expect(again.code).toBe(0);
    expect(again.out).toMatch(/0 imported, 0 updated, 1 unchanged/);
  });

  it("reads the entire/checkpoints/v1 branch store", () => {
    const id = "a3b2c4d5e6f7";
    const commit = commitTree(
      checkpointFiles(`${id.slice(0, 2)}/${id.slice(2)}/`, id, FULL, "2026-09-06T10:05:00Z"),
    );
    git(["update-ref", "refs/heads/entire/checkpoints/v1", commit]);

    const scan = scanEntireCheckpoints(repo);
    expect(scan.checkpoints).toBe(1);
    expect(scan.transcripts[0]!.where).toBe(`refs/heads/entire/checkpoints/v1:a3/b2c4d5e6f7/0/full.jsonl`);
    const r = agit(["import", "--entire", repo, "--dir", store]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/1 imported/);
  });

  it("names a checkpoint it cannot read instead of guessing", () => {
    refCheckpoint("01EEEEEEEEEEEEEEEEEEEEEEEE", FULL, "2026-09-06T10:05:00Z");
    // A checkpoint whose metadata points at a transcript that is not there.
    const broken = checkpointFiles("", "01FFFFFFFFFFFFFFFFFFFFFFFF", FULL, "2026-09-06T10:06:00Z");
    delete broken["0/full.jsonl"];
    git(["update-ref", "refs/entire/checkpoints/FF/01FFFFFFFFFFFFFFFFFFFFFFFF", commitTree(broken)]);
    // And one that is not JSON at all.
    git([
      "update-ref",
      "refs/entire/checkpoints/GG/01GGGGGGGGGGGGGGGGGGGGGGGG",
      commitTree({ "metadata.json": "{oops" }),
    ]);

    const r = agit(["import", "--entire", repo, "--dir", store]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(
      /skipped\s+refs\/entire\/checkpoints\/FF\/\S+: session 0 transcript \/0\/full\.jsonl is not in the tree/,
    );
    expect(r.out).toMatch(/skipped\s+refs\/entire\/checkpoints\/GG\/\S+: missing or not a JSON object/);
    expect(r.out).toMatch(/3 Entire checkpoints, 1 session transcript/);
    expect(r.out).toMatch(/1 imported/);
  });

  it("says so when a repository has no checkpoints, and refuses a directory that is not a repository", () => {
    const none = agit(["import", "--entire", repo, "--dir", store]);
    expect(none.code).toBe(1);
    expect(none.out).toMatch(
      /no Entire checkpoints in .* \(looked at refs\/entire\/checkpoints\/\* and entire\/checkpoints\/v1\)/,
    );

    const plain = mkdtempSync(join(tmpdir(), "agit-entire-plain-"));
    writeFileSync(join(plain, "x.txt"), "x");
    const notRepo = agit(["import", "--entire", plain, "--dir", store]);
    expect(notRepo.code).toBe(1);
    expect(notRepo.out).toMatch(/not a git repository/);
  });

  it("refuses --entire next to --all, --latest or --since, and more than one path", () => {
    for (const flag of [["--all"], ["--latest"], ["--since", "7d"]]) {
      const r = agit(["import", "--entire", ...flag, "--dir", store]);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/--entire reads one repository's checkpoints; drop --/);
    }
    const two = agit(["import", "--entire", repo, repo, "--dir", store]);
    expect(two.code).toBe(2);
  });

  it("names legacy shadow branches, which hold unredacted snapshots, and does not import them", () => {
    refCheckpoint("01HHHHHHHHHHHHHHHHHHHHHHHH", FULL, "2026-09-06T10:05:00Z");
    // What Entire before 0.11.5 left per agent turn, and two branches that only look like it.
    const snapshot = commitTree({ "config.py": 'TOKEN = "not-redacted"\n' });
    git(["update-ref", "refs/heads/entire/5fff95e-e3b0c4", snapshot]);
    git(["update-ref", "refs/heads/entire/fedcba9", snapshot]); // bare form: may be a human branch
    git(["update-ref", "refs/heads/entire/notes", snapshot]);

    expect(scanEntireCheckpoints(repo).legacyShadowBranches).toEqual(["entire/5fff95e-e3b0c4"]);
    const r = agit(["import", "--entire", repo, "--dir", store]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(
      /warning\s+1 legacy Entire shadow branch \(entire\/5fff95e-e3b0c4\): .*unredacted.*git push --all/,
    );
    expect(r.out).toMatch(/1 imported/);
  });
});
