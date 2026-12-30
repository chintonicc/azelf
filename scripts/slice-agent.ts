/**
 * The AGENT seam: which coding agent a slice session runs, and which one reviews
 * a diff before it lands.
 *
 * The fifth seam, and the last hardcoded assumption in this package. Until this
 * file existed, `slice-session.sh` ran the literal word `claude` and
 * `slice-run.ts` shelled out to `claude -p`, which meant azelf was a Claude Code
 * tool that happened to be shaped like a workflow tool. Nothing else about the
 * design cared.
 *
 * Same shape as slice-gates.ts, slice-tracker.ts and slice-launcher.ts: a
 * contract, constructors the config imports, validation in the loader, and the
 * shell told only what it can carry. See slice-launcher.ts for the fullest
 * statement of why these are contracts rather than name strings.
 *
 * THREE CAPABILITIES, AND THEY ARE NOT THE SAME ONE
 * -------------------------------------------------
 * `session` is interactive: a terminal, a human-shaped conversation, an opening
 * instruction, and it runs until someone (or the self-land instruction) ends it.
 * `review` is headless: one prompt in, text out, no tools, bounded time. An
 * agent can have the first without the second — and one that does is still
 * perfectly usable, because the reviews are an enhancement to landing, not a
 * requirement of it.
 *
 * That is why `review` returns `null` rather than throwing: `slice-run.ts` skips
 * the review step and says so, instead of refusing to land.
 *
 * `resolve` is the third, and it is separate from `review` on purpose rather
 * than as a convenience. Review is text-in/text-out and needs no permissions;
 * resolve edits files inside a worktree mid-rebase. Folding the two into one
 * headless capability would hand the reviewer a writable tree, and a reviewer
 * that can edit the tree is a reviewer that can make its own findings go away.
 * They also fail differently: a review that does not return costs a review, a
 * resolution that does not return can leave a half-rebased worktree, which is
 * why `slice-run.ts` verifies the result itself and aborts rather than trusting
 * what the resolver says it did.
 *
 * WHAT THE SHELL GETS
 * -------------------
 * `sessionCommand` only, as an array, with the opening prompt appended by
 * `slice-session.sh` as the final argument. The review half never reaches the
 * shell because nothing in the shell reviews anything — the dispatcher owns
 * landing, and it is TypeScript.
 */

import { spawnSync } from "node:child_process";

/**
 * How hard an agent works on something, lowest first. The words are Claude
 * Code's `--effort`. azelf checks them itself, because Claude Code only warns
 * about one it does not know and goes on at another level.
 */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export const isEffort = (word: unknown): word is Effort =>
  EFFORTS.some((e) => e === word);

/**
 * What a headless review may reach beyond the worktree it runs in: the
 * config's `reviewReadDirs`, already absolute. Empty is the worktree alone.
 *
 * `effort` is the config's `effort.review`, or `effort.default` without one, and
 * never the ticket's own level: a review catches what a lower level lets through.
 * Not there without `effort` in the config.
 */
export type ReviewOptions = { readDirs: string[]; effort?: Effort };

/**
 * What a resolver may run: the config's `resolverCommands`, as command
 * prefixes. Empty means it edits and runs nothing, and the gates judge the
 * result afterwards — which is what every resolution was until this existed:
 * on consumer-b the resolver reported "every Python call in this session was
 * refused" and handed back resolutions it had not tested.
 *
 * `effort` as in `ReviewOptions`.
 */
export type ResolveOptions = { commands: string[]; effort?: Effort };

export type Agent = {
  /** Short, lowercase, for the shell bridge and error messages. */
  name: string;

  /**
   * Why this agent cannot run HERE, or null. Checked by the dispatcher before
   * anything is prepped, exactly like `Launcher.problem()` — a missing binary
   * should be one clear line before a single worktree is created, not a
   * confusing failure in each session afterwards.
   */
  problem(): string | null;

  /**
   * argv PREFIX for an interactive session. `slice-session.sh` appends the
   * opening instruction as the last argument, or runs the prefix alone when
   * started with `--no-start`.
   *
   * A prefix rather than a function of the prompt because this one crosses the
   * shell bridge, and an array of words is the most a bridge can carry. An agent
   * that cannot take its opening instruction as a trailing argument does not fit
   * this seam, and should say so in `problem()` rather than pretend.
   */
  sessionCommand: string[];

  /**
   * Full argv for one headless prompt, or null if this agent has no headless
   * mode. The prompt is passed in because agents differ on whether it is an
   * argument, a flag value, or stdin — and the ones that want stdin can return
   * null until this seam grows a stdin variant, which nothing needs yet.
   *
   * `opts.readDirs` are directories the reviewer may read besides its
   * working directory. An agent that cannot widen its reach ignores them; the
   * prompt names them anyway, so the reviewer at least knows what it was not
   * shown.
   */
  review(prompt: string, opts?: ReviewOptions): string[] | null;

  /**
   * Full argv for a headless run WITH TOOLS, in a given working directory, or
   * null if this agent cannot do that. Distinct from `review` on purpose:
   * `review` is text-in/text-out and needs no permissions, this one edits
   * files. It does not run git: the dispatcher stages each stop's files and
   * continues the rebase itself, so a write permission is all it needs.
   *
   * Optional, and null is a first-class answer — same precedent as `review` and
   * the same consequence: no resolver means the `[a] let an agent resolve it`
   * option is simply not offered and a conflicting slice parks exactly as it
   * did before.
   *
   * The working directory is not a parameter here for the same reason the
   * review's isn't: the dispatcher runs the argv with `cwd` set to the slice's
   * worktree, so an agent that needs to be TOLD its directory does not fit this
   * seam and should return null rather than guess.
   *
   * `opts.commands` are the command prefixes it may run (the consumer's test
   * command, say). An agent with no way to allow a command ignores them, and
   * the prompt still says what the checks are.
   */
  resolve?(prompt: string, opts?: ResolveOptions): string[] | null;

  /**
   * The flags that run a SESSION at this level: they follow `sessionCommand`,
   * before the opening instruction. Optional; without it the config's `effort`
   * is refused. A headless run gets the level in its options instead, because
   * only the agent knows where in that argv a flag may stand.
   */
  effort?(level: Effort): string[];
};

/** Injected so tests never look for a real binary. */
export type Which = (cmd: string) => boolean;

const realWhich: Which = (cmd) =>
  spawnSync("command", ["-v", cmd], { shell: true, encoding: "utf8" })
    .status === 0;

const missing = (agent: string, bin: string): string =>
  `slice.config.ts names the ${agent} agent, but '${bin}' is not on PATH`;

export type ClaudeOptions = {
  /** The binary, if it is not on PATH as `claude`. */
  bin?: string;
  /** Extra flags for the interactive session, e.g. `["--permission-mode", "acceptEdits"]`. */
  sessionFlags?: string[];
  which?: Which;
};

/**
 * Claude Code. The default, and the only one of the two proven end to end —
 * every slice this workflow has run has been a `claude` session.
 *
 * `-p` is its headless mode: one prompt, printed answer, no interactive input.
 * The review prompts ask for a verdict line and nothing else, which is why they
 * need no tools and no MCP servers.
 *
 * So both headless runs get `--strict-mcp-config` and no `--mcp-config`,
 * which is no MCP servers at all. Without it every review and every resolver
 * run started all of the consumer's servers, the project's `.mcp.json`, the
 * user's own and the claude.ai connectors, for a prompt that uses none of
 * them. Checked on claude 2.1.282 on 2026-09-25: nine servers connected
 * without the flag, none with it, connectors included. The resolver edits
 * files with the built-in tools. The session keeps every server: that is
 * where the work is done.
 *
 * `resolve` is the same `-p` plus `--permission-mode acceptEdits`, which is the
 * whole difference: the resolution has to edit the conflicted files, and a run
 * that stops to ask about every edit is a run that hangs until its timeout
 * under `--auto`. `acceptEdits` does not cover `git add`, which is why the
 * dispatcher runs the git and not the resolver: told to finish the rebase
 * itself, it was refused at `git add` and four correct resolutions on
 * consumer-a were thrown away. `acceptEdits` rather than a blanket
 * bypass because the dispatcher verifies the result afterwards regardless — see
 * `resolutionProblem` in slice-resolve.ts — so the permission mode is about not
 * stalling, never about trust.
 */
export function claude(opts: ClaudeOptions = {}): Agent {
  const bin = opts.bin ?? "claude";
  const which = opts.which ?? realWhich;
  // `--add-dir` and `--allowedTools` are VARIADIC: they take every argument
  // up to the next flag, so placed after `-p` they would swallow the prompt.
  // They go first, and `-p` ends them. Each pattern is its own argument; a
  // prefix with spaces (`npm run test`) stays one pattern that way. Checked
  // on claude 2.1.314: two prefixes, one with a space, both ran.
  const reach = (dirs: string[] = []) =>
    dirs.length ? ["--add-dir", ...dirs] : [];
  const allow = (commands: string[] = []) =>
    commands.length
      ? ["--allowedTools", ...commands.map((c) => `Bash(${c}:*)`)]
      : [];
  const effort = (level: Effort) => ["--effort", level];
  const at = (level?: Effort) => (level ? effort(level) : []);
  return {
    name: "claude",
    problem: () => (which(bin) ? null : missing("claude", bin)),
    sessionCommand: [bin, ...(opts.sessionFlags ?? [])],
    effort,
    review: (prompt, o) => [
      bin,
      ...reach(o?.readDirs),
      ...at(o?.effort),
      "-p",
      "--strict-mcp-config",
      prompt,
    ],
    resolve: (prompt, o) => [
      bin,
      ...allow(o?.commands),
      ...at(o?.effort),
      "-p",
      "--strict-mcp-config",
      "--permission-mode",
      "acceptEdits",
      prompt,
    ],
  };
}

export type CodexOptions = {
  bin?: string;
  sessionFlags?: string[];
  /**
   * Whether this Codex build has a headless mode the reviews can use. Defaults
   * to FALSE, deliberately — see the comment in `codex()`.
   */
  headless?: boolean;
  which?: Which;
};

/**
 * OpenAI Codex.
 *
 * `sessionCommand` is `codex "<prompt>"`, which is the documented shape: the
 * first positional argument is the opening instruction.
 *
 * `review` returns null by DEFAULT, and that is a deliberate refusal rather than
 * an omission. Codex's non-interactive invocation (`codex exec`) exists, but it
 * has not been run against this workflow's review prompts on this machine, and a
 * review seam that silently produces nothing — or worse, produces prose with no
 * parseable `VERDICT:` line, which the dispatcher treats as BLOCK — would turn
 * every land into a stall. Skipping the review loudly is the honest failure.
 *
 * Pass `headless: true` once you have verified it; the wiring is here and
 * costs one flag.
 *
 * `resolve` is absent entirely, and `headless: true` does not grant it. That is
 * the same refusal one step further: a conflict resolution needs a headless run
 * that may WRITE, and which flag makes `codex exec` write without stopping to
 * ask has not been run against a real conflicted worktree here. An unverified
 * resolver does not fail the way an unverified reviewer does — it fails with a
 * half-rebased worktree — so the honest default is no resolver and the existing
 * `[r/f/p/q]` prompt. `custom()` is the escape hatch once you have verified it.
 */
export function codex(opts: CodexOptions = {}): Agent {
  const bin = opts.bin ?? "codex";
  const which = opts.which ?? realWhich;
  return {
    name: "codex",
    problem: () => (which(bin) ? null : missing("codex", bin)),
    sessionCommand: [bin, ...(opts.sessionFlags ?? [])],
    review: (prompt) => (opts.headless ? [bin, "exec", prompt] : null),
  };
}

/**
 * Any other agent, described rather than special-cased.
 *
 *   agent: custom({ name: "aider", sessionCommand: ["aider", "--message"] })
 *
 * This exists so that adding an agent does not require editing this file. The
 * four constructors above are conveniences; this is the actual contract.
 */
export type CustomOptions = {
  name: string;
  sessionCommand: string[];
  review?: (prompt: string, opts?: ReviewOptions) => string[] | null;
  /**
   * Headless AND able to write in the worktree. Left out means no resolver,
   * which is a complete answer: the `[a]` option is not offered.
   */
  resolve?: (prompt: string, opts?: ResolveOptions) => string[] | null;
  /** How a level becomes flags. Left out, the config cannot set `effort`. */
  effort?: (level: Effort) => string[];
  which?: Which;
};

export function custom(opts: CustomOptions): Agent {
  const which = opts.which ?? realWhich;
  const bin = opts.sessionCommand[0];
  if (!bin) {
    throw new Error("custom agent: sessionCommand must name a binary");
  }
  return {
    name: opts.name,
    problem: () => (which(bin) ? null : missing(opts.name, bin)),
    sessionCommand: opts.sessionCommand,
    review: opts.review ?? (() => null),
    // Passed through rather than defaulted to `() => null`: the contract makes
    // this one optional, and "absent" is what the dispatcher reads to decide
    // whether the `[a]` option exists at all.
    resolve: opts.resolve,
    // The same: "absent" is what the config check reads.
    effort: opts.effort,
  };
}
