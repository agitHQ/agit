#!/usr/bin/env node
/**
 * Measures two gaps in the record of AI-assisted coding, over an agit store,
 * and prints counts only: no file contents, prompts or paths leave the store.
 *
 * 1. What a structured record can verify, and what it cannot. Source files
 *    changed through an agent's edit tools (file.diff / file.delete) are
 *    verifiable; files written by shell commands can only be inferred from
 *    the command text (shellwrites.ts), and commands that run an inline
 *    program (`python -c`, `node -e`, ...) write nothing a log can read.
 * 2. Circular validation. Sessions in which the agent wrote both a test file
 *    and the source file it is named after (test_foo.py / foo.py,
 *    foo.test.ts / foo.ts, ...), whether those sessions ran tests, and
 *    whether the last test run passed. Name matching is a heuristic: it
 *    misses tests named differently from their subject, and can pair a test
 *    with a same-named file it does not exercise.
 *
 * Usage:
 *   npm run build
 *   node dist/cli.js import --all --dir <store>
 *   node scripts/measure-record-gaps.mjs <store>
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const store = process.argv[2];
if (!store) {
  console.error("usage: node scripts/measure-record-gaps.mjs <store>   (a directory holding .agit/)");
  process.exit(2);
}
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const { shellWrites, byPath } = await import(pathToFileURL(join(repo, "dist", "shellwrites.js")).href);

const TEST_PATH =
  /(^|\/)(tests?|__tests__|specs?)\/|(^|\/)test_[^/]+\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$|Test[^/]*\.java$/i;
const CODE_EXT =
  /\.(py|ipynb|[cm]?[jt]sx?|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|swift|scala|r|jl|m|f90|sh)$/i;
// Scratch and generated locations: a file written there is not source.
const NOT_SOURCE = /(^|\/)(tmp|temp|appdata\/local\/temp|\.cache|node_modules|dist|build|\.git)\//;
const TEST_RUN =
  /\b(pytest|py\.test|vitest|jest|mocha|unittest|nose2|tox|go test|cargo test|npm (run )?test|pnpm (run )?test|yarn (run )?test|ctest|mvn test|gradle test|dotnet test|testthat)\b/i;

const norm = (p) => p.replace(/\\/g, "/").toLowerCase();
const isSource = (p) => CODE_EXT.test(p) && !NOT_SOURCE.test(p);
const stem = (p) =>
  norm(p)
    .split("/")
    .pop()
    .replace(/^test_/, "")
    .replace(/_test(?=\.)/, "")
    .replace(/\.(test|spec)(?=\.)/, "")
    .replace(/\.[^.]+$/, "");

const t = {
  sessions: 0,
  events: 0,
  projects: 0,
  shellCommands: 0,
  inlinePrograms: 0,
  sourceFilesVerified: 0,
  sourceFilesShellOnly: 0,
  testRuns: 0,
  testRunsPassed: 0,
  testRunsFailed: 0,
  sessionsWritingTestAndCode: 0,
  sessionsWithNameMatchedPair: 0,
  nameMatchedPairs: 0,
  pairSessionsThatRanTests: 0,
  pairSessionsWhoseLastRunPassed: 0,
};
const projects = new Set();

const root = join(store, ".agit", "sessions");
if (!existsSync(root)) {
  console.error(`no agit store at ${store}: run \`agit import --all --dir ${store}\` first`);
  process.exit(2);
}
for (const id of readdirSync(root)) {
  const file = join(root, id, "events.jsonl");
  if (!existsSync(file)) continue;
  const events = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  t.sessions++;
  t.events += events.length;
  const start = events.find((e) => e.type === "session.start");
  if (typeof start?.payload.cwd === "string") projects.add(norm(start.payload.cwd));

  const outcome = new Map();
  for (const e of events)
    if (e.type === "tool.result" && typeof e.payload.toolUseId === "string")
      outcome.set(e.payload.toolUseId, e.payload.isError === true ? "failed" : "passed");

  const structured = new Set();
  for (const e of events)
    if ((e.type === "file.diff" || e.type === "file.delete") && typeof e.payload.path === "string")
      structured.add(norm(e.payload.path));

  let ranTests = false;
  let lastRun = null;
  for (const e of events) {
    if (e.type !== "tool.call") continue;
    const cmd = e.payload?.input?.command;
    const text = Array.isArray(cmd) ? cmd.join(" ") : typeof cmd === "string" ? cmd : null;
    if (text === null) continue;
    t.shellCommands++;
    if (!TEST_RUN.test(text)) continue;
    t.testRuns++;
    ranTests = true;
    lastRun = outcome.get(e.payload.toolUseId) ?? null;
    if (lastRun === "passed") t.testRunsPassed++;
    if (lastRun === "failed") t.testRunsFailed++;
  }

  const scan = shellWrites(events);
  t.inlinePrograms += scan.opaque.length;
  const shellOnly = byPath(scan.writes)
    .map((w) => norm(w.path))
    .filter((p) => !structured.has(p));
  t.sourceFilesVerified += [...structured].filter(isSource).length;
  t.sourceFilesShellOnly += new Set(shellOnly.filter(isSource)).size;

  const tests = [...structured].filter((p) => TEST_PATH.test(p));
  const code = [...structured].filter((p) => CODE_EXT.test(p) && !TEST_PATH.test(p));
  if (tests.length > 0 && code.length > 0) t.sessionsWritingTestAndCode++;
  const codeStems = new Set(code.map(stem));
  const pairs = tests.filter((p) => codeStems.has(stem(p))).length;
  if (pairs === 0) continue;
  t.nameMatchedPairs += pairs;
  t.sessionsWithNameMatchedPair++;
  if (ranTests) t.pairSessionsThatRanTests++;
  if (lastRun === "passed") t.pairSessionsWhoseLastRunPassed++;
}
t.projects = projects.size;
console.log(JSON.stringify(t, null, 2));
