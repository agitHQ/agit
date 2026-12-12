/**
 * Read the session transcripts Entire (github.com/entireio/cli) checkpoints
 * into a git repository, so `agit import --entire` can import them without
 * the user digging them out of git first.
 *
 * Entire keeps a checkpoint in one of two places:
 *
 * - one ref per checkpoint, `refs/entire/checkpoints/<shard>/<id>`, whose tree
 *   is the checkpoint itself (the default since Entire 0.10.0);
 * - one branch holding every checkpoint, `entire/checkpoints/v1`, at
 *   `<first two characters of the id>/<the rest>/`.
 *
 * Either way a checkpoint directory has a `metadata.json` that lists its
 * sessions, each with the path of the agent's own transcript (`full.jsonl`)
 * and of a per-session `metadata.json`. The transcript is in the agent's
 * native format, so the ordinary adapters import it.
 *
 * Only reads: nothing here writes to the repository or fetches from a remote.
 * A checkpoint that cannot be read is reported and skipped, never guessed at.
 */
import { execFileSync } from "node:child_process";

export class EntireError extends Error {}

/** One session transcript found in a checkpoint. */
export interface EntireTranscript {
  checkpointId: string;
  /** Position of the session in the checkpoint's `sessions` list. */
  session: number;
  /** `<rev>:<path>` of the transcript blob: where it came from, for reports and meta. */
  where: string;
  /** The session's `created_at`, or "" when its metadata has none. */
  createdAt: string;
  /** The session's `agent`, or "" when its metadata has none. */
  agent: string;
  raw: string;
}

export interface EntireScan {
  transcripts: EntireTranscript[];
  /** Checkpoints found, readable or not. */
  checkpoints: number;
  /** One line per checkpoint or session that could not be read, and why. */
  skipped: string[];
  /** The places that were looked at, for a "nothing found" message. */
  looked: string[];
  /**
   * Shadow branches older Entire versions left behind (`entire/<commit>-<worktree>`).
   * They hold raw, unredacted snapshots of the working tree, are not
   * imported, and are named so the user can delete them.
   */
  legacyShadowBranches: string[];
}

const REF_PREFIX = "refs/entire/checkpoints/";
const V1_BRANCHES = ["refs/heads/entire/checkpoints/v1", "refs/remotes/origin/entire/checkpoints/v1"];
const V1_METADATA = /^([^/]{2})\/([^/]+)\/metadata\.json$/;
/** The shape Entire itself deletes (`entire doctor --force`): a human branch would have to match it by accident. */
const LEGACY_SHADOW = /^entire\/[0-9a-fA-F]{7,}-[0-9a-fA-F]{6}$/;

function git(repoDir: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err as { code?: string; stderr?: string };
    if (e.code === "ENOENT")
      throw new EntireError("git was not found on PATH, so Entire checkpoints cannot be read");
    throw new EntireError((e.stderr ?? "").trim() || `git ${args[0]} failed`);
  }
}

/** A blob's text, or null when the path is not in that tree. */
function readBlob(repoDir: string, rev: string, path: string): string | null {
  try {
    return git(repoDir, ["cat-file", "blob", `${rev}:${path}`]);
  } catch (err) {
    if (err instanceof EntireError && /git was not found/.test(err.message)) throw err;
    return null;
  }
}

function parseObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** A session path as metadata.json writes it ("/0/full.jsonl"), resolved inside the checkpoint first. */
function candidates(dir: string, path: string): string[] {
  const rel = path.replace(/^\/+/, "");
  return dir === "" ? [rel] : [dir + rel, rel];
}

function readFirst(repoDir: string, rev: string, paths: string[]): { path: string; text: string } | null {
  for (const p of paths) {
    const text = readBlob(repoDir, rev, p);
    if (text !== null) return { path: p, text };
  }
  return null;
}

/** Every session of one checkpoint directory (`dir` is "" or ends in "/"). */
function readCheckpoint(
  repoDir: string,
  rev: string,
  dir: string,
  fallbackId: string,
  scan: EntireScan,
): void {
  scan.checkpoints++;
  const label = `${rev}:${dir}metadata.json`;
  const meta = parseObject(readBlob(repoDir, rev, `${dir}metadata.json`));
  if (meta === null) {
    scan.skipped.push(`${label}: missing or not a JSON object`);
    return;
  }
  const id = str(meta.checkpoint_id) || fallbackId;
  const sessions = Array.isArray(meta.sessions) ? meta.sessions : null;
  if (sessions === null || sessions.length === 0) {
    scan.skipped.push(`${label}: lists no sessions`);
    return;
  }
  sessions.forEach((entry, i) => {
    const s = entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const transcriptPath = str(s.transcript);
    if (transcriptPath === "") {
      scan.skipped.push(`${label}: session ${i} names no transcript`);
      return;
    }
    const transcript = readFirst(repoDir, rev, candidates(dir, transcriptPath));
    if (transcript === null) {
      scan.skipped.push(`${label}: session ${i} transcript ${transcriptPath} is not in the tree`);
      return;
    }
    const sessionMetaPath = str(s.metadata);
    const sessionMeta =
      sessionMetaPath === ""
        ? null
        : parseObject(readFirst(repoDir, rev, candidates(dir, sessionMetaPath))?.text ?? null);
    scan.transcripts.push({
      checkpointId: id,
      session: i,
      where: `${rev}:${transcript.path}`,
      createdAt: str(sessionMeta?.created_at),
      agent: str(sessionMeta?.agent),
      raw: transcript.text,
    });
  });
}

/**
 * Every session transcript Entire checkpointed in `repoDir`, oldest first, so
 * a later checkpoint of the same session extends the one imported before it.
 */
export function scanEntireCheckpoints(repoDir: string): EntireScan {
  git(repoDir, ["rev-parse", "--git-dir"]); // a clear error for "not a git repository"
  const scan: EntireScan = {
    transcripts: [],
    checkpoints: 0,
    skipped: [],
    looked: [],
    legacyShadowBranches: [],
  };

  scan.legacyShadowBranches = git(repoDir, [
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads/entire/",
  ])
    .split("\n")
    .filter((b) => LEGACY_SHADOW.test(b))
    .sort();

  scan.looked.push(`${REF_PREFIX}*`);
  const refs = git(repoDir, ["for-each-ref", "--format=%(refname)", REF_PREFIX])
    .split("\n")
    .filter((r) => r !== "");
  for (const ref of refs) readCheckpoint(repoDir, ref, "", ref.slice(ref.lastIndexOf("/") + 1), scan);

  // The branch store: the local branch if there is one, else origin's copy.
  scan.looked.push("entire/checkpoints/v1");
  const branch = V1_BRANCHES.find((b) => {
    try {
      git(repoDir, ["rev-parse", "--verify", "--quiet", `${b}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  });
  if (branch !== undefined) {
    const paths = git(repoDir, ["ls-tree", "-r", "-z", "--name-only", branch]).split("\0");
    for (const p of paths) {
      const m = V1_METADATA.exec(p);
      if (m === null) continue;
      readCheckpoint(repoDir, branch, `${m[1]}/${m[2]}/`, `${m[1]}${m[2]}`, scan);
    }
  }

  scan.transcripts.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) ||
      a.checkpointId.localeCompare(b.checkpointId) ||
      a.session - b.session,
  );
  return scan;
}
