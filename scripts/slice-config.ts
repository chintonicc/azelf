#!/usr/bin/env bun
/**
 * Loader and shell bridge for `slice.config.ts`.
 *
 *   import { config, branchFor, worktreeFor } from "./slice-config";   # from TS
 *   eval "$(bun scripts/slice-config.ts --sh)"                         # from bash
 *   bun scripts/slice-config.ts --tracker get 42                       # the tracker, from bash
 *
 * WHY THIS EXISTS
 * ---------------
 * The slice tooling is half TypeScript (`slice-run.ts`) and half bash
 * (`slice-session.sh`, `slice-land.sh`, `slice-done.sh`, `db-lock-check.sh`,
 * `session-commit.sh`), and both halves need the same six values. Two copies of
 * a setting is two copies that drift — and the way they drift here is silent:
 * the dispatcher builds `ticket/9`, the lander looks for `slices/9`, and the
 * failure surfaces as "no local branch — was it ever created?".
 *
 * So there is one source of truth (`slice.config.ts`), one reader (this file),
 * and the shell half gets its values by asking this file for them rather than
 * by holding its own copy. `--sh` prints shell assignments; `scripts/
 * slice-config.sh` is the two-line wrapper that evals them.
 *
 * The cost is one `bun` spawn per shell script invocation, ~30ms. That is paid
 * on every `session-commit.sh` run, which makes bun a hard dependency of
 * committing — acceptable here, where CLAUDE.md already mandates bun and every
 * other script in this directory calls it. Phase 5 of the extraction plan owns
 * the question of whether the extracted package can afford that.
 *
 * THE TRACKER BRIDGE (`--tracker <verb> <id> …`)
 * ---------------------------------------------
 * The tracker is an object of functions (scripts/slice-tracker.ts), so like the
 * gates it cannot travel through `--sh`. Unlike the gates, the shell half DOES
 * need it: slice-session.sh validates a ticket and writes its brief,
 * slice-land.sh closes it. Rather than have bash re-implement the graph with
 * its own `gh` calls — a second copy of the tracker, drifting — each of those
 * is one call into this file, which loads the config, picks the tracker and
 * answers in a shell-friendly shape (TSV, a bare integer, plain text).
 *
 * The cost is one bun spawn (~30ms plus the tracker's own call) per verb:
 * three in slice-session.sh's launch (get, open-blockers, brief), one in
 * slice-land.sh (close). Both are already paying for a `bun install` or a git
 * push, so this is noise there; it is NOT paid by session-commit.sh, which
 * never touches the tracker. What the bridge deliberately does not offer is
 * `listReady` or the raw blocker list — the shell has no consumer for either,
 * and the graph is the dispatcher's to read.
 */

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Agent, EFFORTS, claude, isEffort } from "./slice-agent";
import type { SliceConfig, TabTitleInfo } from "./slice-config-types";
import {
  decideEffort,
  effortWords,
  freshlyKept,
  readKept,
  writeKept,
} from "./slice-effort";
import { azelfFiles } from "./slice-files";
import { frozenBun, installFor } from "./slice-install";
import { type Launcher, manual } from "./slice-launcher";
import {
  type TicketId,
  type Tracker,
  idFromBranch,
  idPatternProblem,
  openBlockers,
  parentFromBody,
  refFor,
  refsBrief,
  ticketBrief,
} from "./slice-tracker";
import { ownRoot } from "./slice-version";

/**
 * A spec's title, cut to what fits beside a ticket in a tab: the leading
 * `Spec:` / `Epic:` / `PRD:` label goes, then everything from the first `:`,
 * `—`, `–`, `,` or ` - ` on. "Spec: home becomes a feed, Connections becomes
 * Library" is "home becomes a feed"; "Log polls: a question addressed to them"
 * is "Log polls". A title that would cut to nothing is kept whole.
 */
export const shortSpecTitle = (t: string): string => {
  const unlabelled = t.replace(/^\s*(spec|epic|prd)\s*:\s*/i, "");
  const cut = unlabelled.split(/\s*(?::|—|–|,|\s-\s)/)[0]?.trim() ?? "";
  return cut || unlabelled.trim();
};

export const defaultTabTitle = ({
  ref,
  title,
  parentRef,
  parentTitle,
}: TabTitleInfo) =>
  `${ref} ${title}${
    parentRef
      ? ` · ${parentRef}${parentTitle ? ` ${shortSpecTitle(parentTitle)}` : ""}`
      : ""
  }`;

/**
 * Tracker text headed for a terminal — the tab title's escape sequence, and
 * the `get` line slice-session.sh echoes — so anything that could end or start
 * an escape (C0 and C1 controls, DEL) is not text here. An issue title
 * carrying `\x07` or `\x1b]` would otherwise write to the terminal on the
 * maintainer's machine, and a tab or newline in one would split `get`'s TSV.
 * Spaces keep the words apart.
 */
export const terminalSafe = (s: string): string =>
  s
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The MAIN checkout of the CONSUMER repo — not the caller's worktree, and not
 * this package.
 *
 * Two separate corrections live in this one function, and dropping either one
 * has been a real bug.
 *
 * `import.meta.url` is wrong now. While this file was vendored in the project
 * it described, its own directory was the repo; installed as a dependency it
 * resolves to `node_modules/azelf`, whose git root is either absent or — worse,
 * if the package is a sibling checkout — a completely different repo whose
 * `master` the tooling would then try to land onto. So the anchor is the
 * WORKING DIRECTORY, which every entry point already guarantees: the shell half
 * documents "sourced after cd-ing to a checkout root", and the dispatcher runs
 * from one.
 *
 * `--git-common-dir` is the older correction and still load-bearing. Every
 * slice worktree is a full checkout, so cwd is frequently a worktree rather
 * than the main tree, and the worktree's own path is the wrong answer: from
 * `consumer-a-ticket-9` the naive version computed `consumer-a-ticket-9-ticket-9`,
 * missed the reuse check, and tried to add a second worktree on a branch
 * already in use. See slice-session.sh's `common_dir` block.
 */
function findRepoRoot(): string {
  const here = resolve(process.env.SLICE_REPO_ROOT ?? process.cwd());
  try {
    const proc = spawnSync(
      "git",
      ["-C", here, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8" },
    );
    if (proc.status === 0 && proc.stdout.trim()) {
      return dirname(proc.stdout.trim());
    }
  } catch {
    // Not a git checkout, or git is unavailable. `here` is the honest answer.
  }
  return here;
}

export const repoRoot = findRepoRoot();
export const repoName = basename(repoRoot);

/**
 * Fails loudly and specifically. A config typo that reaches the tooling turns
 * into an unlandable branch or a lock that never engages, and neither says
 * "your config is wrong" on its own.
 */
function validate(c: SliceConfig): SliceConfig {
  const bad = (why: string): never => {
    throw new Error(`slice.config.ts: ${why}`);
  };
  if (!c.baseBranch) bad("baseBranch must be a non-empty branch name");
  if (!c.branchPattern.includes("{n}")) {
    bad("branchPattern must contain {n} — it is the ticket id");
  }
  if (!c.worktreeDir.includes("{n}")) {
    bad("worktreeDir must contain {n}, or every slice shares one directory");
  }
  if (c.branchPattern.split("{n}").length !== 2) {
    bad("branchPattern must contain {n} exactly once, or it cannot round-trip");
  }
  if (!c.readyLabel) bad("readyLabel must be a non-empty label name");
  if (
    c.startPromptParent !== undefined &&
    (typeof c.startPromptParent !== "string" || !c.startPromptParent.trim())
  ) {
    bad(
      "startPromptParent must be a sentence, or left out — empty, {parent} would say nothing for a ticket that has a parent spec",
    );
  }
  if (c.exclusiveLockLabel !== undefined) {
    if (typeof c.exclusiveLockLabel !== "string" || !c.exclusiveLockLabel) {
      bad("exclusiveLockLabel must be a non-empty label name, or left out");
    }
    if (!c.exclusiveLockPaths?.length) {
      bad(
        "exclusiveLockLabel is set but exclusiveLockPaths is empty — the label has nothing to protect",
      );
    }
  }
  if (c.humanLabel !== undefined) {
    if (typeof c.humanLabel !== "string" || !c.humanLabel) {
      bad("humanLabel must be a non-empty label name, or left out");
    }
    if (c.humanLabel === c.readyLabel) {
      bad(
        "humanLabel is the same as readyLabel — one label cannot mean both an agent's ticket and a person's",
      );
    }
  }
  for (const key of ["overlapIgnore", "numberedIgnore"] as const) {
    const list = c[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      bad(`${key} must be an array of path patterns, or left out`);
    }
    for (const [i, p] of list.entries()) {
      if (typeof p !== "string" || !p) {
        bad(`${key}[${i}] must be a non-empty path pattern`);
      }
      // A leading `./` or `/` never matches: git prints repo-relative paths
      // with neither, so such a pattern would silently ignore nothing.
      if (p.startsWith("/") || p.startsWith("./")) {
        bad(`${key}[${i}] ("${p}") must be repo-relative — no leading / or ./`);
      }
    }
  }
  if (c.testOnBase !== undefined) {
    if (
      typeof c.testOnBase !== "object" ||
      c.testOnBase === null ||
      typeof c.testOnBase.command !== "function"
    ) {
      bad(
        "testOnBase must be { command: (files) => string[] }, or left out — command returns the argv that runs those test files",
      );
    }
    const patterns = c.testOnBase.files;
    if (
      patterns !== undefined &&
      !(
        Array.isArray(patterns) &&
        patterns.length > 0 &&
        patterns.every((f) => typeof f === "string" && f)
      )
    ) {
      bad(
        "testOnBase.files must be a non-empty array of path patterns, or left out",
      );
    }
  }
  if (
    c.minFreeDiskGb !== undefined &&
    !(Number.isFinite(c.minFreeDiskGb) && c.minFreeDiskGb >= 0)
  ) {
    bad(
      "minFreeDiskGb must be a number of GB, 0 or more — 0 turns the disk check off",
    );
  }
  if (
    c.landGatesAtOnce !== undefined &&
    !(Number.isInteger(c.landGatesAtOnce) && c.landGatesAtOnce >= 0)
  ) {
    bad(
      "landGatesAtOnce must be a whole number, 0 or more: how many lands may run their gates at once on this machine — 0 sets no limit",
    );
  }
  if (c.ports !== undefined) {
    const p = c.ports as { from?: unknown; size?: unknown } | null;
    const from = p?.from;
    const size = p?.size ?? 10;
    if (
      !Number.isInteger(from) ||
      !Number.isInteger(size) ||
      (from as number) < 1024 ||
      (size as number) < 1 ||
      (from as number) + (size as number) - 1 > 65535
    ) {
      bad(
        "ports must be { from, size? }: whole numbers, from 1024 on, size 1 or more (10 when left out), the first block ending by 65535",
      );
    }
  }
  if (c.keepAwake !== undefined && typeof c.keepAwake !== "boolean") {
    bad(
      "keepAwake must be true or false — false lets the Mac sleep under a run",
    );
  }
  if (
    c.quietAfterMinutes !== undefined &&
    !(Number.isFinite(c.quietAfterMinutes) && c.quietAfterMinutes >= 0)
  ) {
    bad(
      "quietAfterMinutes must be a number of minutes, 0 or more — 0 never calls a session quiet",
    );
  }
  if (!Array.isArray(c.gates)) bad("gates must be an array of gates");
  for (const [i, g] of c.gates.entries()) {
    if (!g || typeof g.name !== "string" || typeof g.run !== "function") {
      bad(
        `gates[${i}] is not a gate — build it with exitCode, exitCodeOverFiles or baselineDiff from scripts/slice-gates.ts`,
      );
    }
    // An empty list would skip the gate for every slice, and a bare string
    // would be read character by character: both say "never run" by accident.
    const when: unknown = g.when;
    if (
      when !== undefined &&
      !(
        Array.isArray(when) &&
        when.length > 0 &&
        when.every((p) => typeof p === "string" && p !== "")
      )
    ) {
      bad(
        `gates[${i}] (\`${g.name}\`): when must be a non-empty array of path patterns, like ["ios/**"]`,
      );
    }
    // Printed under --no-ci as what the run goes without: an empty one would
    // say "nothing" by accident.
    const covers: unknown = g.covers;
    if (
      covers !== undefined &&
      !(typeof covers === "string" && covers.trim() !== "")
    ) {
      bad(
        `gates[${i}] (\`${g.name}\`): covers must be a non-empty string — what this gate checks that the local gates do not`,
      );
    }
    const atCommit: unknown = g.atCommit;
    if (atCommit !== undefined && typeof atCommit !== "boolean") {
      bad(`gates[${i}] (\`${g.name}\`): atCommit must be true or false`);
    }
    // A gate that waits for CI on the pushed commit has nothing to judge right
    // after a local one: it would push, or wait out its deadline, per commit.
    if (atCommit && g.landOnly) {
      bad(
        `gates[${i}] (\`${g.name}\`): atCommit and landOnly do not go together — this gate judges the pushed commit, and runs at the land only`,
      );
    }
  }
  // Deliberately NOT rejected: `gates: []`. It means "land whatever is
  // committed", which is a legitimate choice for a repo with no toolchain, and
  // the dispatcher prints it in its startup summary so it is never a surprise.
  const t = c.tracker;
  if (!t || typeof t !== "object") {
    bad(
      "tracker is missing — build it with github() from scripts/slice-tracker.ts",
    );
  }
  for (const m of ["listReady", "get", "blockers", "body", "close"] as const) {
    if (typeof t[m] !== "function") {
      bad(
        `tracker.${m} is not a function — a tracker is the five-method contract in scripts/slice-tracker.ts`,
      );
    }
  }
  if (!t.name) bad("tracker.name must be a non-empty string");
  if (typeof t.idPattern !== "string") {
    bad("tracker.idPattern must be a regex source string");
  }
  const problem = idPatternProblem(t.idPattern);
  if (problem) bad(`tracker.idPattern ${problem}`);
  if (typeof t.refTemplate !== "string" || !t.refTemplate.includes("{n}")) {
    bad(
      "tracker.refTemplate must contain {n} — it is how a ticket is written for humans",
    );
  }
  // Absent is fine — that is `manual()`. Present and malformed is not.
  const l = c.launcher;
  if (l !== undefined) {
    if (!l || typeof l !== "object" || typeof l.open !== "function") {
      bad(
        "launcher is not a launcher — build it with manual(), warp() or tmux() from scripts/slice-launcher.ts, or leave it out for manual",
      );
    }
    if (!l.name) bad("launcher.name must be a non-empty string");
    if (l.starts !== "command" && l.starts !== "marker") {
      bad(
        `launcher.starts must be "command" or "marker" (got ${JSON.stringify(
          l.starts,
        )}) — slice-session.sh decides whether to park flags from it`,
      );
    }
    if (!(Number.isFinite(l.startingGraceMs) && l.startingGraceMs > 0)) {
      bad("launcher.startingGraceMs must be a positive number of milliseconds");
    }
    if (typeof l.problem !== "function") {
      bad("launcher.problem must be a function returning a reason or null");
    }
  }
  // Absent is fine — claude() is the default, and a real one. Malformed is not.
  if (c.agent !== undefined) {
    const a = c.agent;
    if (!a || typeof a !== "object") {
      bad(
        "agent is not an agent — build it with claude(), codex() or custom() from scripts/slice-agent.ts, or leave it out for claude",
      );
    }
    if (typeof a.name !== "string" || a.name.length === 0) {
      bad("agent.name must be a non-empty string");
    }
    if (typeof a.problem !== "function") {
      bad("agent.problem must be a function returning a reason or null");
    }
    if (typeof a.review !== "function") {
      bad(
        "agent.review must be a function returning argv, or null when the agent has no headless mode",
      );
    }
    // Optional in a way `review` is not: absent means the dispatcher never
    // offers to resolve a conflict, which is the behaviour every agent had
    // before this capability existed. Present and not a function is still a
    // typo worth naming.
    if (a.resolve !== undefined && typeof a.resolve !== "function") {
      bad(
        "agent.resolve must be a function returning argv for a headless run WITH TOOLS, or null — leave it out entirely if the agent cannot edit files headlessly",
      );
    }
    if (
      !Array.isArray(a.sessionCommand) ||
      a.sessionCommand.length === 0 ||
      a.sessionCommand.some((w) => typeof w !== "string")
    ) {
      bad(
        "agent.sessionCommand must be a non-empty array of strings — the argv prefix the opening prompt is appended to",
      );
    }
  }
  if (c.effort !== undefined) {
    const e: unknown = c.effort;
    const levels = EFFORTS.join(", ");
    if (typeof e !== "object" || e === null || !("default" in e)) {
      bad(
        `effort must be { default: <level> }, one of ${levels} — left out, sessions start as they always did`,
      );
    }
    const {
      default: level,
      review,
      ...more
    } = c.effort as Record<string, unknown>;
    if (!isEffort(level)) {
      bad(
        `effort.default is ${JSON.stringify(
          level,
        )}, which is no level — it must be one of ${levels}`,
      );
    }
    if (review !== undefined && !isEffort(review)) {
      bad(
        `effort.review is ${JSON.stringify(
          review,
        )}, which is no level — it must be one of ${levels}, or left out for effort.default`,
      );
    }
    if ("choose" in more) {
      bad(
        "effort.choose is not built yet: no model chooses a level — take it out, and label a ticket effort:<level> instead",
      );
    }
    const a = c.agent ?? claude();
    if (typeof a.effort !== "function") {
      bad(
        `effort is set, but the agent ${a.name} has no effort(level), so azelf cannot tell it one — take effort out, or give the agent effort: (level) => [its flags]`,
      );
    }
    if (a.sessionCommand.some((w) => /^--effort(=|$)/.test(w))) {
      bad(
        "effort and an --effort in the agent's sessionFlags both set the level of a session — take --effort out of sessionFlags, and make it effort.default",
      );
    }
    for (const l of EFFORTS) {
      const flags: unknown = a.effort?.(l);
      if (!Array.isArray(flags) || flags.some((w) => typeof w !== "string")) {
        bad(
          "agent.effort must return an array of strings, the flags of a level",
        );
      }
    }
  }
  if (
    c.tabTitle !== undefined &&
    c.tabTitle !== false &&
    typeof c.tabTitle !== "function"
  ) {
    bad(
      "tabTitle must be a function ({ ref, title, parentRef, parentTitle }) => string, or false to leave the tab's title alone",
    );
  }
  if (c.wrapCommand !== undefined) {
    if (
      !Array.isArray(c.wrapCommand) ||
      c.wrapCommand.some((w) => typeof w !== "string")
    ) {
      bad("wrapCommand must be an array of strings, or left out entirely");
    }
  }
  // `[]` is a real answer ("install nothing"); a bare string would be run
  // character by character, and an empty word is a command that cannot exist.
  if (c.install !== undefined) {
    if (
      !Array.isArray(c.install) ||
      c.install.some((w) => typeof w !== "string" || w === "")
    ) {
      bad(
        'install must be an array of non-empty strings, like ["npm", "ci"] — [] installs nothing, and left out the lockfile decides',
      );
    }
  }
  if (
    c.installTimeoutMinutes !== undefined &&
    !(Number.isFinite(c.installTimeoutMinutes) && c.installTimeoutMinutes >= 0)
  ) {
    bad(
      "installTimeoutMinutes must be a number of minutes, 0 or more — 0 sets no limit",
    );
  }
  if (c.startCheck !== undefined) {
    if (
      !Array.isArray(c.startCheck) ||
      c.startCheck.some((w) => typeof w !== "string" || w === "")
    ) {
      bad(
        'startCheck must be an array of non-empty strings, like ["./scripts/may-start.sh"] — [] or left out asks nothing',
      );
    }
  }
  if (c.afterLand !== undefined) {
    if (
      !Array.isArray(c.afterLand) ||
      c.afterLand.some((w) => typeof w !== "string" || w === "")
    ) {
      bad(
        'afterLand must be an array of non-empty strings, like ["./scripts/health.sh"] — [] or left out runs nothing',
      );
    }
  }
  if (c.afterLandCi !== undefined) {
    const a: unknown = c.afterLandCi;
    const workflows = (a as { workflows?: unknown } | null)?.workflows;
    const deadline = (a as { deadlineMinutes?: unknown } | null)
      ?.deadlineMinutes;
    if (
      typeof a !== "object" ||
      a === null ||
      !Array.isArray(workflows) ||
      workflows.length === 0 ||
      workflows.some((w) => typeof w !== "string" || w.trim() === "")
    ) {
      bad(
        'afterLandCi must be { workflows: [...] } with at least one workflow name and no empty one, like { workflows: ["Tests"] } — left out, nothing is read',
      );
    }
    if (
      deadline !== undefined &&
      !(
        typeof deadline === "number" &&
        Number.isFinite(deadline) &&
        deadline > 0
      )
    ) {
      bad(
        `afterLandCi.deadlineMinutes must be a positive number of minutes, not ${String(
          deadline,
        )}`,
      );
    }
  }
  if (c.reviewReadDirs !== undefined) {
    if (
      !Array.isArray(c.reviewReadDirs) ||
      c.reviewReadDirs.some((d) => typeof d !== "string" || d.trim() === "")
    ) {
      bad(
        'reviewReadDirs must be an array of directories, like ["../api"] — relative to the repo root, or absolute',
      );
    } else {
      c.reviewReadDirs.forEach((d, i) => {
        const abs = resolve(repoRoot, d);
        if (!existsSync(abs) || !statSync(abs).isDirectory()) {
          bad(`reviewReadDirs[${i}] (${d}) is not a directory: ${abs}`);
        }
      });
    }
  }
  if (c.refresh !== undefined) {
    const words = (a: unknown): a is string[] =>
      Array.isArray(a) &&
      a.length > 0 &&
      a.every((w) => typeof w === "string" && w.trim() !== "");
    if (
      !Array.isArray(c.refresh) ||
      c.refresh.some(
        (s) =>
          !s ||
          typeof s !== "object" ||
          !words(s.when) ||
          !words(s.run) ||
          (s.name !== undefined && typeof s.name !== "string"),
      )
    ) {
      bad(
        'refresh must be an array of { when: [path patterns], run: [argv], name? }, like [{ when: ["requirements*.txt"], run: ["pip", "install", "-r", "requirements.txt"] }]',
      );
    }
  }
  if (c.resolverCommands !== undefined) {
    if (
      !Array.isArray(c.resolverCommands) ||
      c.resolverCommands.some((w) => typeof w !== "string" || w.trim() === "")
    ) {
      bad(
        'resolverCommands must be an array of non-empty command prefixes, like ["npm test"] — [] or left out lets the resolver run nothing',
      );
    }
  }
  return c;
}

/**
 * Where the consumer's `slice.config.ts` is.
 *
 * Searched upward from the repo root rather than imported by a fixed relative
 * path, because this package no longer lives inside the project it configures.
 * `SLICE_CONFIG` overrides it — that is how the tests point the loader at a
 * fixture, and how a repo that keeps its config somewhere other than the root
 * says so.
 *
 * The walk stops at the filesystem root and the error names both the directory
 * it started from and the fix. A missing config used to be impossible (it was a
 * static import, so it was a compile error); now it is a run-time condition,
 * and it is the FIRST thing a new consumer will hit.
 */
function findConfigPath(): string {
  const override = process.env.SLICE_CONFIG;
  if (override) {
    const p = resolve(override);
    if (!existsSync(p)) {
      throw new Error(`SLICE_CONFIG points at ${p}, which does not exist`);
    }
    return p;
  }
  let dir = repoRoot;
  for (;;) {
    const p = join(dir, "slice.config.ts");
    if (existsSync(p)) return p;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `no slice.config.ts found in ${repoRoot} or any parent.
       run \`azelf init\` there, or set SLICE_CONFIG to its path.`,
  );
}

export const configPath = findConfigPath();

/**
 * The config imports the package by name, and Bun resolves that name from the
 * config's own directory, through the repo's node_modules. A repo that cannot
 * take azelf as a dependency has none there (consumer-b: a Python repo with no
 * package.json, and an npm repo whose CI `npm ci` would refuse a dependency
 * its lockfile does not list). It runs azelf from a checkout through
 * AZELF_DIR, and the import below failed before the first ticket:
 * `Cannot find module '@chintonicc/azelf' from '<repo>/slice.config.ts'`.
 *
 * So the config's source is rewritten as it loads. The package name and its
 * one other export, `/package.json`, point at the package that is running.
 * That is the copy the scripts are, too: with AZELF_DIR set in a repo that also
 * has the package in node_modules, the config used to load the other one. Any
 * other subpath is left alone and fails with Bun's own message, as before.
 *
 * - `onLoad`, not `onResolve`: a runtime `onResolve` was never asked about the
 *   bare name (bun 1.3.5), and the import failed as it did without it.
 * - Only the config file. A helper module it imports loads as it is, so only
 *   slice.config.ts can import the package by name. The README says so.
 * - The filter is the path as found and as resolved, ignoring case. Bun hands
 *   `onLoad` the path with symlinks resolved but the case as it was typed:
 *   macOS's /tmp is the one, a ~/documents typed in lower case the other.
 * - Under vitest there is no `Bun`, and vitest resolves the name itself.
 */
const PACKAGE_IMPORT = /(["'])@chintonicc\/azelf(\/package\.json)?\1/g;
if (typeof Bun !== "undefined") {
  const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const paths = [...new Set([configPath, realpathSync(configPath)])];
  Bun.plugin({
    name: "azelf: the config's import of azelf",
    setup(build) {
      build.onLoad(
        { filter: new RegExp(`^(?:${paths.map(literal).join("|")})$`, "i") },
        async ({ path }) => ({
          contents: (await Bun.file(path).text()).replace(
            PACKAGE_IMPORT,
            (_, _quote, json) =>
              JSON.stringify(join(ownRoot, json ? "package.json" : "index.ts")),
          ),
          loader: "ts",
        }),
      );
    },
  });
}

/**
 * Top-level await, deliberately. The config is a TypeScript module holding
 * FUNCTIONS — gates, a tracker, a launcher — so it cannot be read as data, and
 * its path is not known until run time, so it cannot be a static import. Every
 * importer of this file already awaits it through the module graph.
 */
const userConfig: SliceConfig = (await import(configPath)).default;

export const config: SliceConfig = validate(userConfig);
export const tracker: Tracker = config.tracker;
/** The configured launcher, or `manual()` — the default is a real launcher, not a missing one. */
export const launcher: Launcher = config.launcher ?? manual();
/** The configured agent, or `claude()` — the default is a real agent, not a missing one. */
export const agent: Agent = config.agent ?? claude();
/** The configured disk floor, or 10 GB. */
export const minFreeDiskGb: number = config.minFreeDiskGb ?? 10;
/** How many lands may run their gates at once on this machine, or 2; 0 is no limit. */
export const landGatesAtOnce: number = config.landGatesAtOnce ?? 2;
/** The spec reviewer's extra directories, absolute; `[]` without the setting. */
export const reviewReadDirs: string[] = (config.reviewReadDirs ?? []).map((d) =>
  resolve(repoRoot, d),
);
/** Minutes without a sign of work before a session is quiet, or 30; 0 is off. */
export const quietAfterMinutes: number = config.quietAfterMinutes ?? 30;
/** Minutes one run of the install step may take, or 10; 0 is no limit. */
export const installTimeoutMinutes: number = config.installTimeoutMinutes ?? 10;

/** What a ticket without an `effort:` label runs at, or null without `effort`. */
export const defaultEffort = config.effort?.default ?? null;

/** What reviews and the resolver run at, or null without `effort`. */
export const reviewEffort = config.effort?.review ?? defaultEffort;

/** Is this argument a ticket id, by the tracker's own definition? */
export const isTicketId = (s: string): boolean =>
  new RegExp(tracker.idPattern).test(s);

/**
 * `#42` on GitHub, `ENG-42` on Linear — whatever the tracker says. A blocker
 * in another project (`owner/repo#42`, see slice-tracker.ts) is not this
 * tracker's id, is already written for humans, and is left as it is.
 */
export const ref = (id: TicketId): string =>
  isTicketId(id) ? refFor(tracker.refTemplate, id) : id;

/** `.split().join()` rather than `replaceAll`, which needs a newer lib target. */
const fill = (tpl: string, n: TicketId): string =>
  tpl.split("{n}").join(n).split("{repo}").join(repoName);

export const branchFor = (n: TicketId): string => fill(config.branchPattern, n);

export const worktreeFor = (n: TicketId): string =>
  resolve(repoRoot, fill(config.worktreeDir, n));

/**
 * The other half of `branchFor`, and the reason `branchPattern` is constrained
 * to one `{n}`. `slice-done.sh` runs inside a worktree knowing only its branch
 * name, and has to name the ticket back to you.
 *
 * What counts as an id in the middle is the tracker's `idPattern`, the same
 * one that guards argv in the dispatcher and the shell scripts and that
 * `slice_ticket_from_branch` in slice-config.sh tests with `=~`. One
 * definition, read in five places, so `ENG-123` either works everywhere or
 * is refused everywhere.
 */
export const ticketFromBranch = (branch: string): TicketId | null =>
  idFromBranch(config.branchPattern, tracker.idPattern, branch);

// ─── shell bridge ─────────────────────────────────────────────────────────
// Single-quote everything and escape embedded quotes the POSIX way, so a value
// containing a space, a `$` or a newline survives the eval intact. The start
// prompt is a full English sentence, so this is not hypothetical.

const shq = (s: string): string => `'${s.split("'").join(`'\\''`)}'`;
const shArray = (name: string, items: string[]): string =>
  `${name}=(${items.map(shq).join(" ")})`;

export function shellAssignments(): string {
  // The prep's install step, decided here (the config, else the lockfile in
  // the MAIN checkout — a fresh worktree has the same one) so the shell and
  // the dispatcher's reinstall after a rebase read one rule. The `why` is
  // what slice-session.sh prints beside the command, or in place of it.
  const install = installFor(config.install, repoRoot, "prep");
  const frozen = frozenBun(install.argv, repoRoot);
  return [
    `SLICE_REPO_ROOT=${shq(repoRoot)}`,
    `SLICE_REPO_NAME=${shq(repoName)}`,
    `SLICE_BASE_BRANCH=${shq(config.baseBranch)}`,
    `SLICE_BRANCH_PATTERN=${shq(config.branchPattern)}`,
    `SLICE_WORKTREE_DIR=${shq(config.worktreeDir)}`,
    `SLICE_READY_LABEL=${shq(config.readyLabel)}`,
    `SLICE_START_PROMPT=${shq(config.startPrompt)}`,
    // Empty when left out: slice-session.sh holds the default sentence.
    `SLICE_START_PROMPT_PARENT=${shq(config.startPromptParent ?? "")}`,
    // The tracker's data, not its methods — those are behind --tracker.
    `SLICE_TRACKER_NAME=${shq(tracker.name)}`,
    `SLICE_TICKET_ID_PATTERN=${shq(tracker.idPattern)}`,
    `SLICE_TICKET_REF_TEMPLATE=${shq(tracker.refTemplate)}`,
    // The launcher's name and what its launch carries. `open` and `problem`
    // stay on the TS side — the shell never launches anything; it only needs
    // to know whether the autostart hook will, so it can park flags for it.
    `SLICE_LAUNCHER_NAME=${shq(launcher.name)}`,
    `SLICE_LAUNCHER_STARTS=${shq(launcher.starts)}`,
    // The agent's name, and the argv prefix a session is started with —
    // slice-session.sh appends the opening prompt as the final argument. The
    // review half never crosses: nothing in the shell reviews anything.
    `SLICE_AGENT_NAME=${shq(agent.name)}`,
    shArray("SLICE_AGENT_SESSION_CMD", agent.sessionCommand),
    // Prepended to the agent's command by slice-session.sh. Empty by default,
    // and an empty array is a legitimate value — see wrapCommand's comment for
    // what used to be here instead.
    shArray("SLICE_WRAP_COMMAND", config.wrapCommand ?? []),
    shArray("SLICE_EXCLUSIVE_LOCK_PATHS", config.exclusiveLockPaths),
    `SLICE_EXCLUSIVE_LOCK_LABEL=${shq(config.exclusiveLockLabel ?? "")}`,
    `SLICE_HUMAN_LABEL=${shq(config.humanLabel ?? "")}`,
    shArray("SLICE_PROVISION_COPY", config.provisionCopy),
    // azelf's own files, by azelf's list: the prep copies each one the main
    // checkout has untracked and the worktree lacks. A consumer used to name
    // them in provisionCopy, and that copy of the list drifted (slice-files.ts).
    shArray("SLICE_AZELF_FILES", azelfFiles()),
    shArray("SLICE_INSTALL", install.argv),
    `SLICE_INSTALL_WHY=${shq(install.why)}`,
    shArray("SLICE_INSTALL_UNFROZEN", install.unfrozen ?? []),
    `SLICE_INSTALL_LOCKFILE=${shq(frozen?.lockfile ?? "")}`,
    shArray("SLICE_INSTALL_UNSAVED", frozen?.unsaved ?? []),
    `SLICE_INSTALL_TIMEOUT_MINUTES=${shq(String(installTimeoutMinutes))}`,
    shArray("SLICE_AFTER_LAND", config.afterLand ?? []),
    // Whether slice-session.sh asks `startCheck` for a session started by hand:
    // `1` or empty. The command itself stays with slice-start-check.ts.
    `SLICE_HAS_START_CHECK=${shq(config.startCheck?.length ? "1" : "")}`,
    // Whether session-commit.sh asks for the `atCommit` gates after a commit:
    // `1` or empty. Without one, a commit starts no second bun.
    `SLICE_HAS_AT_COMMIT_GATES=${shq(
      config.gates.some((g) => g.atCommit) ? "1" : "",
    )}`,
    // A slice's ports (`ports`): empty `from` is none. The prep picks the
    // block, because it is the prep that knows the other worktrees.
    `SLICE_PORTS_FROM=${shq(String(config.ports?.from ?? ""))}`,
    `SLICE_PORTS_SIZE=${shq(String(config.ports?.size ?? 10))}`,
    // Empty without `effort`, and then the function is not there either. A
    // function, because the agent alone knows the flags of a level.
    `SLICE_EFFORT_DEFAULT=${shq(defaultEffort ?? "")}`,
    ...(defaultEffort
      ? [
          `slice_effort_flags() { case "$1" in ${EFFORTS.map(
            (l) =>
              `${l}) ${shArray(
                "SLICE_EFFORT_FLAGS",
                agent.effort?.(l) ?? [],
              )};;`,
          ).join(" ")} *) return 1;; esac; }`,
        ]
      : []),
  ].join("\n");
}

/**
 * The verbs the shell half needs, each answered in a shape bash can read
 * without jq. Exit 64 for a usage error, 1 for a tracker failure (message on
 * stderr, nothing on stdout — so a `$(…)` capture is empty, never half a line).
 *
 *   get <id>            state<TAB>ready<TAB>human<TAB>title
 *                       (ready: carries readyLabel; human: carries humanLabel)
 *   open-blockers <id>  the number of blockers still open, as an integer
 *   brief <id>          the .slice-ticket.md text — title, url, body
 *   parent <id>         the same for the ticket its body names under
 *                       `## Parent`; nothing, exit 0, when it names none
 *   tab-title <id>      the terminal tab's title, one line; empty when off
 *   effort <id>         the level its session runs at, for one that a person
 *                       starts by hand; decided and kept when nothing is yet
 *   close <id> <text>   close it, with that comment
 */
function trackerCli(args: string[]): never {
  const [verb, id, ...rest] = args;
  const usage = (): never => {
    console.error(
      "usage: slice-config.ts --tracker get|open-blockers|brief|parent|refs|tab-title|effort <id> | close <id> <comment>",
    );
    process.exit(64);
  };
  if (!verb || !id) usage();
  if (!isTicketId(id)) {
    console.error(
      `error: '${id}' is not a ${tracker.name} ticket id (expected ${tracker.idPattern})`,
    );
    process.exit(64);
  }
  try {
    switch (verb) {
      case "get": {
        const t = tracker.get(id);
        const ready = t.labels.includes(config.readyLabel);
        const human =
          config.humanLabel !== undefined &&
          t.labels.includes(config.humanLabel);
        console.log(
          [t.state, String(ready), String(human), terminalSafe(t.title)].join(
            "\t",
          ),
        );
        break;
      }
      case "open-blockers":
        console.log(String(openBlockers(tracker.blockers(id)).length));
        break;
      case "brief": {
        console.log(ticketBrief(tracker, id));
        break;
      }
      case "parent": {
        const parent = parentFromBody(tracker.body(id), tracker);
        if (!parent || parent === id) break;
        const t = tracker.get(parent);
        const body = tracker.body(parent) || "(no body)";
        console.log(
          `# ${ref(parent)} — ${t.title}\n\n${t.url}\n\n---\n\n${body}`,
        );
        break;
      }
      case "refs": {
        const refs = refsBrief(tracker, id);
        if (refs) console.log(refs);
        break;
      }
      case "tab-title": {
        if (config.tabTitle === false) break;
        const t = tracker.get(id);
        const parent = parentFromBody(tracker.body(id), tracker);
        // The parent's title is a second tracker call, and the one that may
        // fail without costing the tab its name: it falls back to the ref.
        let parentTitle: string | null = null;
        if (parent) {
          try {
            parentTitle = tracker.get(parent).title;
          } catch {
            // Left null: the default then shows the parent's ref alone.
          }
        }
        const make = config.tabTitle ?? defaultTabTitle;
        console.log(
          terminalSafe(
            make({
              ref: ref(id),
              title: t.title,
              parentRef: parent ? ref(parent) : null,
              parentTitle,
            }),
          ),
        );
        break;
      }
      case "effort": {
        if (!defaultEffort) break;
        const wt = worktreeFor(id);
        let kept = readKept(wt);
        if (!kept) {
          const words = effortWords(tracker.get(id).labels);
          kept = freshlyKept(decideEffort(words, defaultEffort));
          writeKept(wt, kept);
        }
        console.log(kept.level);
        break;
      }
      case "close": {
        const comment = rest[0];
        if (comment === undefined) usage();
        tracker.close(id, comment as string);
        break;
      }
      default:
        usage();
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  process.exit(0);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "--sh") {
    console.log(shellAssignments());
  } else if (argv[0] === "--tracker") {
    trackerCli(argv.slice(1));
  } else {
    // Gates, the tracker and the launcher are functions; show their names
    // rather than dropping them silently.
    console.log(
      JSON.stringify(
        {
          ...config,
          gates: config.gates.map((g) => g.name),
          tracker: tracker.name,
          launcher: launcher.name,
        },
        null,
        2,
      ),
    );
  }
}
