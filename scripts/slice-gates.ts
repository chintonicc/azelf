/**
 * The landing gates, as SHAPES rather than commands.
 *
 *   exitCode(cmd)                                   # `bun run test`
 *   exitCodeOverFiles(cmd)                          # `biome check <changed files>`
 *   baselineDiff({ cmd, errorMatch, normalize })    # `tsc`, with standing debt
 *   ciRuns({ workflows })                           # GitHub Actions on the slice's SHA
 *
 * `slice.config.ts` picks and orders them under `gates`; `slice-run.ts` hands
 * them to `runGates` before every land. Nothing here reads the config, on
 * purpose — the config imports the constructors from this file, and a module
 * that imported the config back would be a cycle.
 *
 * WHY SHAPES AND NOT COMMANDS
 * ---------------------------
 * A gate that is just a command string cannot express what the three real
 * gates need. A test suite is an exit code. A linter is an exit code, but it
 * has to be handed the changed-file list or it judges the whole tree. And a
 * typechecker with a standing baseline of pre-existing errors is neither: it
 * must run TWICE, in the main checkout and in the slice, and fail only on the
 * errors that are new. The differences are in the shape of the check, so the
 * seam is a function per shape, not a string per project.
 *
 * THE CONTRACT: A GATE IS READ-ONLY
 * ---------------------------------
 * A gate observes the worktree it is judging and must not write to it. This
 * is not a style preference; it is what makes the land safe to automate:
 *
 *  - A gate that edits files dirties the worktree, and the dispatcher then
 *    refuses to land it as "someone kept working after marking it done".
 *  - Worse, if it edits AND the land still goes through, it lands changes
 *    nobody reviewed — the reviewer saw the diff before the gate rewrote it.
 *
 * The trap is real and it is one word wide: `biome check <files>` observes;
 * `bun run format` is `biome check --apply .`, which rewrites the whole tree.
 * This repo hit the human-facing half of that on 2026-09-07, when the tree-wide
 * form rewrote 891 files under another live session (see scripts/format.sh).
 *
 * `runGates` enforces the contract rather than trusting it: after every gate
 * it checks `git status` in the worktree, and a gate that left anything behind
 * fails the land by name, regardless of its own verdict. So configuring the
 * mutating command is still a mistake, but it is now a loud one that lands
 * nothing, instead of a quiet one that lands everything.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  type CiRun,
  ghRepoOf,
  listRuns,
  listRunsArgv,
  newestPerWorkflow,
  whyNotStarted,
} from "./slice-ci";
import { NET_RETRY_SECONDS, isNetworkError } from "./slice-net";
import { ignores } from "./slice-overlap";

// ─── the seam ─────────────────────────────────────────────────────────────

/**
 * Runs a command and never throws — a gate's verdict IS the exit status, so
 * a non-zero exit is an answer, not an error. `out` must carry stdout and
 * stderr joined: tsc reports on stdout, biome on stderr, and a gate that reads
 * output has to see both.
 */
export type Exec = (cmd: string[], cwd: string) => { ok: boolean; out: string };

export type GateContext = {
  /** The slice's worktree — the checkout being judged. Every gate runs here. */
  worktree: string;
  /**
   * The checkout whose errors are the standing debt — in practice the main
   * checkout, on the base branch. Only `baselineDiff` reads it. The slice was
   * rebased onto that branch just before the gates run, so what it is compared
   * against is what it will actually land on.
   */
  baselineDir: string;
  /** Paths changed on the branch relative to the base, as `git diff --name-only` prints them. */
  changedFiles: string[];
  exec: Exec;
  /**
   * Where a gate that waits says what it is waiting for, while it waits. The
   * dispatcher prints each line under "running N gate(s) …". Optional: a gate
   * works without it, and only `ciRuns` uses it. A gate that runs a command
   * reports that command's output in `detail` instead.
   */
  log?: (line: string) => void;
  /**
   * Called as each gate ends, green or red, once per gate and after its
   * retries. The dispatcher prints `gateLine` of it and keeps a green one's
   * output. Not called for a skipped gate, which did not run.
   */
  onGateEnd?: (end: GateEnd) => void;
  /** Go on after a red gate and report them all. See `runGates`. */
  keepGoing?: boolean;
  /**
   * Judge a tree with changes in progress: the state before is the reference,
   * and a gate is named only if it changed that state. For the run after a
   * commit (`atCommit`). See `runGates`.
   */
  dirtyOk?: boolean;
};

/** How one gate went. See `GateContext.onGateEnd`. */
export type GateEnd = {
  gate: string;
  ok: boolean;
  /** Wall time, every attempt included. */
  ms: number;
  /** The attempt that decided, counted from 0: 1 is the first retry. */
  retry: number;
  /** A green gate's `output`, absent for a gate that ran no command. */
  output?: string;
  /** What the gate says about its own verdict. */
  note?: string;
};

export type GateResult =
  | {
      ok: true;
      /**
       * Everything the command printed, "" when it printed nothing. Its last
       * line is shown and the rest kept in a file: on consumer-b three slices
       * in one day ran an 11-minute suite again after a green run, because
       * nothing said that it had run or how many tests it had. Leave it out
       * when the gate ran no command.
       */
      output?: string;
      /** What the output alone does not say, shown before its last line. */
      note?: string;
    }
  | {
      ok: false;
      /** One line, printed after "✗ #n not landed —". */
      why: string;
      /** Supporting lines: the errors introduced, the tail of a failing run. */
      detail?: string[];
      /**
       * Everything the command printed, when `detail` is only its tail. The
       * dispatcher keeps it in a file: a runner that prints the red part first
       * and a table of everything after it has the one line that matters
       * outside any tail.
       */
      output?: string;
      /**
       * The gate could not judge, and the slice is not the cause: CI that
       * never started (`ciRuns`). `runGates` does not retry it, and the
       * dispatcher parks the slice as `ci` rather than `gates`, with no
       * retry on a base move. CI does not come back because the base moved.
       */
      unavailable?: true;
    };

export type Gate = {
  /** Shown while running and named in the failure line. */
  name: string;
  run: (ctx: GateContext) => GateResult;
  /**
   * How many times `runGates` re-runs this gate after it fails, before the
   * failure counts. 0 when absent. See `runGates` for why it is per gate.
   */
  retries?: number;
  /** The paths it judges; it runs only when the diff touches one. See `gateApplies`. */
  when?: string[];
  /**
   * It judges a commit origin has (`ciRuns` waits for CI on the pushed SHA),
   * so it can only run at the land. A gate run by hand or by the session —
   * `azelf gates`, `azelf run --gates` — skips it and says it runs at the land.
   */
  landOnly?: true;
  /**
   * What this gate checks that the local gates do not, in the consumer's
   * words. `ciRuns` carries it, and `azelf run --no-ci` prints it, so a run
   * without CI says what it goes without.
   */
  covers?: string;
  /** It also runs after each commit of a slice session, as a warning. See `GateOptions`. */
  atCommit?: true;
};

/** What every gate shape takes besides its command. */
export type GateOptions = {
  /** Appended to the failure line: what a human should do about it. */
  hint?: string;
  /** Re-runs after a failure, for a gate that is flaky under load. Default 0. */
  retries?: number;
  /**
   * Path patterns, as `ignores()` in slice-overlap.ts reads them: `*` within a
   * directory, `**` across them, a trailing `/` for a directory's contents.
   * The gate runs only for a slice that changes a file matching one of them,
   * and runs always without it. For a check that is expensive and judges one
   * part of the tree: a native build, `["ios/**", "android/**"]`.
   */
  when?: string[];
  /**
   * Run it after every commit in a slice worktree too (`session-commit.sh`),
   * so a red is seen when it is made and not at the end of the build. A
   * warning only: the commit stands, and the land's run is the verdict. For a
   * gate that is cheap and judges commits, not files in progress: it runs on a
   * tree with the session's next changes in it. Not with `ciRuns`, which needs
   * a push. From consumer-b's Backend #197, whose zone gate found a file from the
   * slice's first commit at the end of a finished build.
   */
  atCommit?: boolean;
};

// ─── the three shapes ─────────────────────────────────────────────────────

const withHint = (why: string, hint?: string) =>
  hint ? `${why} (${hint})` : why;

/** `{ atCommit: true }` when asked for, and no key at all otherwise. */
const atCommitOf = (opts: GateOptions): Pick<Gate, "atCommit"> =>
  opts.atCommit ? { atCommit: true } : {};

/** The last few lines of a run, for a failure that would otherwise be just "exited non-zero". */
const tail = (out: string, n = 10): string[] =>
  out
    .split("\n")
    .filter((l) => l.trim())
    .slice(-n);

/**
 * Pass iff the command exits zero in the worktree. Test suites.
 *
 * `hint` is appended to the failure line — the place to say what a human
 * should do about it, in the project's own words.
 */
export function exitCode(cmd: string[], opts: GateOptions = {}): Gate {
  const name = cmd.join(" ");
  return {
    name,
    retries: opts.retries,
    when: opts.when,
    ...atCommitOf(opts),
    run(ctx) {
      const { ok, out } = ctx.exec(cmd, ctx.worktree);
      if (ok) return { ok: true, output: out };
      return {
        ok: false,
        why: withHint(`\`${name}\` failed`, opts.hint),
        detail: tail(out),
        output: out,
      };
    },
  };
}

/**
 * Pass iff the command exits zero when handed the changed-file list. Linters.
 *
 * Only files that still exist in the worktree are passed: a slice that deletes
 * a file has "changed" it, and a linter handed a path that is gone reports an
 * I/O error rather than nothing. With no surviving files there is nothing to
 * lint and the gate passes without running — running the linter with NO paths
 * would have it check the whole tree, which is a different gate.
 */
export function exitCodeOverFiles(cmd: string[], opts: GateOptions = {}): Gate {
  const name = cmd.join(" ");
  return {
    name,
    retries: opts.retries,
    when: opts.when,
    ...atCommitOf(opts),
    run(ctx) {
      const files = ctx.changedFiles.filter((f) =>
        existsSync(join(ctx.worktree, f)),
      );
      if (files.length === 0) {
        return { ok: true, note: "not run, no changed file is left to check" };
      }
      const { ok, out } = ctx.exec([...cmd, ...files], ctx.worktree);
      if (ok) return { ok: true, output: out };
      return {
        ok: false,
        why: withHint(`\`${name}\` failed on the changed files`, opts.hint),
        detail: tail(out),
        output: out,
      };
    },
  };
}

/**
 * Multiset difference: every element of `candidate` that is not matched by a
 * still-unconsumed element of `baseline`.
 *
 * A multiset, not a Set: each baseline entry is consumed once, so a SECOND
 * copy of an error that already exists counts as introduced. That is the
 * case a Set difference gets wrong — a slice that duplicates a broken pattern
 * has added an error even though the text is not new.
 */
export function multisetDifference(
  baseline: string[],
  candidate: string[],
): string[] {
  const remaining = [...baseline];
  return candidate.filter((e) => {
    const at = remaining.indexOf(e);
    if (at === -1) return true;
    remaining.splice(at, 1);
    return false;
  });
}

export type BaselineDiffOptions = {
  cmd: string[];
  /**
   * Which output lines are errors. Tool-specific and unavoidable: tsc says
   * `error TS2345`, mypy says `error:`, clippy says `error[E0308]`. A RegExp
   * is tested per line; a function is called per line.
   */
  errorMatch: RegExp | ((line: string) => boolean);
  /**
   * Strips the parts of an error line that move when unrelated code moves.
   * For tsc that is `(line,col)`: inserting one line near the top of a file
   * shifts every error below it, and without this every one of those would
   * read as new. Required, because what counts as position is per-tool too.
   */
  normalize: (line: string) => string;
} & GateOptions;

/**
 * For tools with a standing baseline of errors, where a non-zero exit is
 * normal and the only question is which errors are NEW.
 *
 * Runs the command twice — in `baselineDir` and in the worktree — and fails
 * on the multiset difference of the normalized error lines.
 *
 * This replaced the obvious shortcut, "does any error name a file the slice
 * touched?", because that check is wrong in both directions (ADR 0001, #28):
 * a file can be both in the baseline and one slices routinely touch, so the
 * slice inherits blame for errors already on master; and a type change breaks
 * files the slice never edited, which the shortcut cannot see. #12 was blocked
 * on 2026-09-04 by four "errors it touched", three of them verbatim on master.
 *
 * A worktree run that exits non-zero without a single matching line is
 * reported as a crash, not a pass: a compiler that fell over has judged
 * nothing, and "no new errors" would be the wrong reading of its silence.
 */
export function baselineDiff(opts: BaselineDiffOptions): Gate {
  const name = opts.cmd.join(" ");
  // A /g or /y RegExp is stateful across `.test` calls and would skip every
  // other line. Rebuilt without those flags so a caller can't be bitten by it.
  const matches =
    typeof opts.errorMatch === "function"
      ? opts.errorMatch
      : (() => {
          const re = new RegExp(
            opts.errorMatch.source,
            opts.errorMatch.flags.replace(/[gy]/g, ""),
          );
          return (line: string) => re.test(line);
        })();
  const errorsIn = (ctx: GateContext, cwd: string) => {
    const { ok, out } = ctx.exec(opts.cmd, cwd);
    const errors = out.split("\n").filter(matches).map(opts.normalize);
    return { ok, errors, out };
  };
  return {
    name,
    retries: opts.retries,
    when: opts.when,
    ...atCommitOf(opts),
    run(ctx) {
      const baseline = errorsIn(ctx, ctx.baselineDir);
      const candidate = errorsIn(ctx, ctx.worktree);
      if (!candidate.ok && candidate.errors.length === 0) {
        return {
          ok: false,
          why: `\`${name}\` exited non-zero in the slice without reporting a single error — did it crash?`,
          detail: tail(candidate.out),
          output: candidate.out,
        };
      }
      const introduced = multisetDifference(baseline.errors, candidate.errors);
      if (introduced.length === 0) {
        // The last line of a run with standing debt is often one of its errors,
        // which beside a ✓ needs saying.
        const standing = candidate.errors.length;
        return {
          ok: true,
          output: candidate.out,
          ...(standing ? { note: `${standing} known error(s), none new` } : {}),
        };
      }
      return {
        ok: false,
        why: withHint(
          `${introduced.length} error(s) from \`${name}\` it introduced (baseline is ${baseline.errors.length})`,
          opts.hint,
        ),
        detail: introduced,
      };
    },
  };
}

// ─── CI on the slice's SHA ────────────────────────────────────────────────

export type CiRunsOptions = {
  /**
   * The GitHub Actions workflows that must succeed on the slice's SHA, by the
   * name GitHub shows for them. All of them; one that never runs is a red gate
   * at the deadline, not a pass.
   */
  workflows: string[];
  /** How long to wait for them before the gate is red. Default 45. */
  deadlineMinutes?: number;
  /** The pause between two looks at the runs. Default 20. */
  pollSeconds?: number;
  /**
   * What this CI checks that the local gates do not, as one line: consumer-b's
   * is a clean install on Linux without `.env`, and the Docker image build.
   * azelf cannot know it. `azelf run --no-ci` prints it in its preamble, as
   * what that run goes without.
   */
  covers?: string;
} & GateOptions;

type CiVerdict =
  | { kind: "green" }
  /** Completed and not a success, in the order the workflows were named. */
  | { kind: "done"; failed: CiRun[] }
  | { kind: "open"; running: string[]; missing: string[] };

// Kept importable from here, where it was first: the tests and any consumer
// that took it from this module.
export { ghRepoOf };

/**
 * Pass iff GitHub Actions ran every named workflow on exactly the SHA that is
 * about to land, and each succeeded. For a project whose rule is "green CI on
 * the pushed SHA before the base branch moves": the dispatcher gates locally
 * and pushes the base right after, so the CI run has to happen inside a gate.
 *
 *   ciRuns({ workflows: ["Tests", "Docker-Gate"] })
 *
 * Ported from consumer-b's backend, whose own script did this from its
 * adoption. What it does, and why:
 *
 *  - **Already green, no push.** A retry with no new head costs one call.
 *  - **A branch of its own per SHA**, `azelf-ci/<branch>-<sha12>`, never the
 *    slice's branch. Under `--auto` the base moves, the land rebases, and a
 *    second push of the slice's branch would be a force push. A name per SHA
 *    never needs one. It is deleted at the end, green or red; the runs stay
 *    readable through `gh run list --commit <sha>`. The workflows have to run
 *    on a push to it: on every branch, or at least on `azelf-ci/**`.
 *  - **The branch is deleted before the push too.** A dispatcher killed while
 *    it waited leaves the branch at this SHA, and pushing it again would change
 *    nothing on GitHub and start no workflow.
 *  - **Only runs created after the push count.** The newest run on the SHA is
 *    noted before it, so an old red run from an earlier attempt does not fail
 *    the retry. After the push, the newest run per workflow decides.
 *  - **A deadline, counted in waits.** Every look and every sleep goes through
 *    `ctx.exec`, so the tests drive it with no clock; the real wait runs past
 *    the deadline by what the looks themselves take, a second or two each.
 *  - **gh failing before the push fails the gate** (not installed, signed out,
 *    no such repo). During the wait it is one look that found nothing, and the
 *    deadline names the last failure.
 *  - **It says what it waits for**, through `ctx.log`: the push, then each
 *    change in the workflows, not every look. Without it the dispatcher's log
 *    goes quiet for as long as CI takes.
 *  - **A run that never started is not red.** A failed run is asked whether
 *    any of its jobs ran a step (`whyNotStarted`, slice-ci.ts). When none of
 *    the failed workflows started, the gate is `unavailable`, with GitHub's
 *    reason word for word: an account out of minutes is not the slice's
 *    fault, and the dispatcher parks it as `ci`. One that started and failed
 *    is red, even beside one that did not.
 *
 * The repo is origin's, from its URL, because origin is where the push goes:
 * gh's own guess prefers an `upstream` remote. Read-only like every gate: the
 * pushes move refs, which `git status` does not show.
 *
 * It holds the dispatcher for as long as CI takes, gate lock included, like
 * any slow gate. Put it last, so a red local suite never pushes.
 */
export function ciRuns(opts: CiRunsOptions): Gate {
  const { workflows } = opts;
  if (!workflows.length || workflows.some((w) => !w.trim())) {
    throw new Error(
      "ciRuns: workflows must name at least one workflow, and no empty name — with none, every SHA would pass",
    );
  }
  if (opts.covers !== undefined && !opts.covers.trim()) {
    throw new Error(
      "ciRuns: covers must say what this CI checks that the local gates do not — leave it out rather than empty",
    );
  }
  const deadlineMinutes = opts.deadlineMinutes ?? 45;
  const pollSeconds = opts.pollSeconds ?? 20;
  for (const [key, v] of [
    ["deadlineMinutes", deadlineMinutes],
    ["pollSeconds", pollSeconds],
  ] as const) {
    if (!Number.isFinite(v) || v <= 0) {
      throw new Error(`ciRuns: ${key} must be a positive number, not ${v}`);
    }
  }
  const polls = Math.ceil((deadlineMinutes * 60) / pollSeconds);
  const name = `CI: ${workflows.join(", ")}`;
  const minutes = `${deadlineMinutes} minute${
    deadlineMinutes === 1 ? "" : "s"
  }`;
  /** Each workflow's state, in the order they were named. */
  const progress = (running: string[], missing: string[]) =>
    workflows
      .map(
        (w) =>
          `\`${w}\` ${
            running.includes(w)
              ? "running"
              : missing.includes(w)
                ? "not started"
                : "passed"
          }`,
      )
      .join(", ");

  return {
    name,
    retries: opts.retries,
    when: opts.when,
    landOnly: true,
    ...(opts.covers ? { covers: opts.covers.trim() } : {}),
    // Carried, not dropped, so the config refuses it by name: a gate that waits
    // for CI on a push has nothing to judge right after a local commit.
    ...atCommitOf(opts),
    run(ctx) {
      const red = (why: string, detail?: string[]): GateResult => ({
        ok: false,
        why: withHint(`CI: ${why}`, opts.hint),
        ...(detail ? { detail } : {}),
      });
      const git = (...args: string[]) =>
        ctx.exec(["git", ...args], ctx.worktree);

      const branch = git("branch", "--show-current").out.trim();
      if (!branch) {
        return red(
          "the worktree is on a detached HEAD — the CI push is named after its branch",
        );
      }
      const head = git("rev-parse", "HEAD");
      const sha = head.out.trim();
      if (!head.ok || !/^[0-9a-f]{40}$/.test(sha)) {
        return red("could not read the worktree's HEAD", tail(head.out));
      }
      const short = sha.slice(0, 7);
      const originUrl = git("remote", "get-url", "origin").out.trim();
      const repo = ghRepoOf(originUrl);
      if (!repo) {
        return red(
          `origin is not a GitHub repository (${originUrl}) — ciRuns reads GitHub Actions through gh`,
        );
      }
      const listCmd = listRunsArgv(repo, sha).join(" ");
      const look = () => listRuns(ctx.exec, ctx.worktree, repo, sha);
      const verdict = (runs: CiRun[], after: number): CiVerdict => {
        const newest = newestPerWorkflow(runs, workflows, after);
        const running: string[] = [];
        const missing: string[] = [];
        const failed: CiRun[] = [];
        for (const wf of workflows) {
          const run = newest.get(wf);
          if (!run) missing.push(wf);
          else if (run.status !== "completed") running.push(wf);
          else if (run.conclusion !== "success") failed.push(run);
        }
        if (failed.length) return { kind: "done", failed };
        return running.length || missing.length
          ? { kind: "open", running, missing }
          : { kind: "green" };
      };
      /**
       * The verdict on the workflows that finished and failed. One that
       * started and failed is red, the first named deciding, because then
       * the slice may be the cause. Only when none of them started could CI
       * not judge: on consumer-b's Backend #246 that was an account out of
       * minutes, read as a red CI, and two green slices parked.
       */
      const judged = (failed: CiRun[]): GateResult => {
        const notStarted: { run: CiRun; why: string }[] = [];
        for (const run of failed) {
          const why = whyNotStarted(ctx.exec, ctx.worktree, repo, run);
          if (why === null) {
            return red(
              `\`${run.name}\` is ${
                run.conclusion || "not a success"
              } on ${short}`,
              [run.url, listCmd],
            );
          }
          notStarted.push({ run, why });
        }
        const [first] = notStarted as [{ run: CiRun; why: string }];
        // No hint: it speaks to a red CI, and this one judged nothing.
        return {
          ok: false,
          unavailable: true,
          why: `CI: ${notStarted
            .map(({ run }) => `\`${run.name}\``)
            .join(", ")} did not start on ${short} — GitHub: "${first.why}"`,
          detail: [
            first.run.url,
            `gh run view ${first.run.databaseId} -R ${repo}`,
          ],
        };
      };

      /**
       * `attempt` again while what `failed` reads from its answer is the
       * network. On consumer-b's Backend #190 one `Can't assign requested
       * address` read as "the push was refused", and parked a green slice.
       */
      const patiently = <T>(
        attempt: () => T,
        failed: (r: T) => string | null,
      ): T => {
        let r = attempt();
        for (const seconds of NET_RETRY_SECONDS) {
          const said = failed(r);
          if (said === null || !isNetworkError(said)) break;
          ctx.log?.(`CI: could not reach GitHub — trying again in ${seconds}s`);
          ctx.exec(["sleep", String(seconds)], ctx.worktree);
          r = attempt();
        }
        return r;
      };

      const first = patiently(look, (r) =>
        "error" in r ? r.error.join("\n") : null,
      );
      if ("error" in first) {
        return red(`gh could not list the runs on ${short}`, first.error);
      }
      if (verdict(first.runs, 0).kind === "green") return { ok: true };
      const after = Math.max(0, ...first.runs.map((r) => r.databaseId));

      const ciRef = `refs/heads/azelf-ci/${branch.replaceAll(
        "/",
        "-",
      )}-${sha.slice(0, 12)}`;
      const ciBranch = ciRef.slice("refs/heads/".length);
      const remove = () => git("push", "-q", "origin", `:${ciRef}`);
      remove();
      const pushed = patiently(
        () => git("push", "-q", "origin", `HEAD:${ciRef}`),
        (r) => (r.ok ? null : r.out),
      );
      if (!pushed.ok) {
        return red(
          isNetworkError(pushed.out)
            ? `could not reach origin to push ${short} to ${ciBranch}`
            : `the push of ${short} to ${ciBranch} was refused`,
          tail(pushed.out),
        );
      }
      const say = (line: string) => ctx.log?.(`CI: ${line}`);
      say(
        `pushed ${short} as ${ciBranch} — waiting for ${workflows
          .map((w) => `\`${w}\``)
          .join(", ")}, at most ${minutes}`,
      );
      let told = progress([], workflows);
      /** Says `state` when it is not what was said last. */
      const tell = (state: string, waits: number) => {
        if (state === told) return;
        told = state;
        const s = Math.round(waits * pollSeconds);
        const m = Math.floor(s / 60);
        const elapsed = m ? `${m}m${s % 60 ? `${s % 60}s` : ""}` : `${s}s`;
        say(`${state} (after ${elapsed})`);
      };
      try {
        let last: CiVerdict = { kind: "open", running: [], missing: workflows };
        let lastError: string[] | null = null;
        for (let i = 0; i < polls; i++) {
          ctx.exec(["sleep", String(pollSeconds)], ctx.worktree);
          const now = look();
          if ("error" in now) {
            lastError = now.error;
            tell("gh could not list the runs — looking again", i + 1);
            continue;
          }
          lastError = null;
          last = verdict(now.runs, after);
          if (last.kind === "green") return { ok: true };
          if (last.kind === "done") return judged(last.failed);
          tell(progress(last.running, last.missing), i + 1);
        }
        const open = last.kind === "open" ? last : { running: [], missing: [] };
        const state = [
          ...open.running.map((w) => `\`${w}\` still running`),
          ...open.missing.map((w) => `\`${w}\` never started`),
        ].join(", ");
        return red(`not finished on ${short} after ${minutes} — ${state}`, [
          listCmd,
          ...(lastError
            ? [`The last look at the runs failed: ${lastError.join(" ")}`]
            : open.missing.length
              ? [
                  "A workflow that never starts: check its name, and that it runs on a push to azelf-ci/**.",
                ]
              : []),
        ]);
      } finally {
        remove();
      }
    },
  };
}

// ─── the runner ───────────────────────────────────────────────────────────

/**
 * `null` when git itself could not answer — a missing worktree, a broken
 * checkout. That is not "clean": an empty answer from a failed command is how
 * a gate that wrote to a tree we couldn't even see would slip through.
 */
const dirtyPaths = (ctx: GateContext): string[] | null => {
  const { ok, out } = ctx.exec(["git", "status", "--porcelain"], ctx.worktree);
  if (!ok) return null;
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
};

const unreadable = (worktree: string) =>
  `could not read the worktree's git status at ${worktree} — refusing to judge what cannot be seen`;

/** A gate that failed and then passed: `retry` is the run that passed, 1-based. */
export type Flaky = { gate: string; retry: number };

type Red = Extract<GateResult, { ok: false }>;

/** One red gate of a run; `gate` is "worktree" when no gate could be asked. */
export type GateFailure = Omit<Red, "ok"> & { gate: string };

/**
 * What `runGates` answers: the verdict, which gates passed only on a retry,
 * and which were skipped because the diff touches none of their paths. A red
 * run is its first failure, with `failures` holding every one. It is
 * `unavailable` when every failure is: no gate found the slice wanting, and
 * one could not judge it.
 */
export type GatesResult = { flaky: Flaky[]; skipped: string[] } & (
  | { ok: true }
  | (Red & { failures: GateFailure[] })
);

/**
 * Whether `gate` judges a diff that changed `changedFiles`: always without
 * `when`, and otherwise when one file matches one of its patterns. A deleted
 * file counts — removing a native source is a change to the native build.
 */
export function gateApplies(gate: Gate, changedFiles: string[]): boolean {
  if (!gate.when) return true;
  return changedFiles.some(ignores(gate.when));
}

/** `text` on one line, cut to `max` characters. */
const oneLine = (text: string, max: number): string => {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max
    ? `${chars.slice(0, max - 1).join("")}…`
    : chars.join("");
};

/**
 * A gate's name as the log shows it. The shapes name a gate after its command,
 * so it says what ran; a `bash -c` script can be longer than a line.
 */
export const gateLabel = (name: string): string => `\`${oneLine(name, 80)}\``;

/** `0.4s`, `41s`, `9m1s`: a gate takes anything from an instant to an hour. */
const took = (ms: number): string => {
  if (ms < 9950) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  if (!m) return `${s}s`;
  return s % 60 ? `${m}m${s % 60}s` : `${m}m`;
};

/**
 * The last line with something on it, as a person would see it: without color
 * codes, and of a progress line that redraws itself only the last state.
 */
const lastLine = (output: string): string | undefined =>
  stripVTControlCharacters(output)
    .split(/[\r\n]+/)
    .filter((l) => l.trim())
    .at(-1);

/**
 * One gate's line in the log:
 *
 *   ✓ `uv run pytest` — 9m1s: 1423 passed in 541.20s
 *
 * A red gate gets its name and duration only; what it printed follows at the
 * end of the run, with its hint.
 */
export function gateLine(end: GateEnd): string {
  const last = end.output === undefined ? undefined : lastLine(end.output);
  const facts = [
    took(end.ms),
    ...(end.retry ? [`on retry ${end.retry}`] : []),
    ...(end.note ? [end.note] : []),
    ...(end.output !== undefined && last === undefined ? ["no output"] : []),
  ].join(", ");
  return `${end.ok ? "✓" : "✗"} ${gateLabel(end.gate)} — ${facts}${
    last === undefined ? "" : `: ${oneLine(last, 120)}`
  }`;
}

/**
 * Run the gates in order and stop at the first failure.
 *
 * The worktree must be clean going in, and is checked again after EVERY gate:
 * that is how the read-only contract at the top of this file is enforced
 * rather than hoped for. A gate that left the tree dirty fails the land by
 * name — before its own verdict is even considered, because a gate that
 * writes has disqualified itself whatever it concluded.
 *
 * A gate with `retries` is re-run after a failure, and the write check runs
 * after every attempt. Opt-in and per gate, because retrying a deterministic
 * gate (tsc, a linter) only doubles what a real failure costs. It is for the
 * test suite under a wave's load: on consumer-a, at a load average near 30, a
 * 5-second test timeout parked three green slices that never touched the code
 * under test. A pass on a retry is still a pass, and is reported in `flaky`
 * so that it is seen, not buried. A result that is `unavailable` is not
 * retried: a gate that could not judge is not flaky.
 *
 * A gate whose `when` matches none of `ctx.changedFiles` is not run, and is
 * named in `skipped`. Skipped is not passed: the caller says which is which.
 *
 * With `ctx.keepGoing` a red gate does not end the run. It is for a session
 * about to say it is stuck, where a person has to decide on what was red:
 * on consumer-b's Backend #197 the first gate was red and that run said nothing
 * about the suite. Not the default, because a session fixing a lint finding
 * would pay for the whole suite every time, and not at a land, where a red slice
 * does not land whatever the rest say. A gate that wrote still ends it: what
 * follows would be judging a tree that gate changed.
 *
 * With `ctx.dirtyOk` a dirty tree is judged as it is, for the run after a
 * commit, where the session's next files are in progress. What `git status`
 * said before is the reference, and a gate is named for any line it added or
 * took away. A gate that writes to a file already changed adds no line, and is
 * not seen here; the land's run on a clean tree sees it.
 */
export function runGates(gates: Gate[], ctx: GateContext): GatesResult {
  const flaky: Flaky[] = [];
  const skipped: string[] = [];
  const failures: GateFailure[] = [];
  const verdict = (): GatesResult => {
    const [first] = failures;
    if (!first) return { ok: true, flaky, skipped };
    const { why, detail, output } = first;
    // Unavailable only when nothing else is red: a red suite beside CI that
    // never started is a red slice.
    const unavailable = failures.every((f) => f.unavailable)
      ? ({ unavailable: true } as const)
      : {};
    return {
      ok: false,
      why,
      detail,
      output,
      ...unavailable,
      flaky,
      skipped,
      failures,
    };
  };
  const stop = (failure: GateFailure): GatesResult => {
    failures.push(failure);
    return verdict();
  };

  const before = dirtyPaths(ctx);
  if (before === null) {
    return stop({ gate: "worktree", why: unreadable(ctx.worktree) });
  }
  if (before.length && !ctx.dirtyOk) {
    return stop({
      gate: "worktree",
      why: "worktree is dirty before any gate ran — commit or revert first",
      detail: before,
    });
  }
  for (const gate of gates) {
    if (!gateApplies(gate, ctx.changedFiles)) {
      skipped.push(gate.name);
      continue;
    }
    const retries = Math.max(0, Math.floor(gate.retries ?? 0));
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      const result = gate.run(ctx);
      const ms = Date.now() - started;
      const ended = (end: Pick<GateEnd, "ok" | "output" | "note">) =>
        ctx.onGateEnd?.({ gate: gate.name, ms, retry: attempt, ...end });
      const after = dirtyPaths(ctx);
      if (after === null) {
        ended({ ok: false });
        return stop({ gate: gate.name, why: unreadable(ctx.worktree) });
      }
      const wrote = [
        ...after.filter((l) => !before.includes(l)),
        ...before.filter((l) => !after.includes(l)),
      ];
      if (wrote.length) {
        ended({ ok: false });
        return stop({
          gate: gate.name,
          why: `gate \`${gate.name}\` modified the worktree — gates must be read-only (scripts/slice-gates.ts). Revert it, then fix the gate.`,
          detail: wrote,
        });
      }
      if (result.ok) {
        ended(result);
        if (attempt > 0) flaky.push({ gate: gate.name, retry: attempt });
        break;
      }
      // A gate that could not judge is not flaky: retrying CI that never
      // started pushes and waits again for the same answer.
      if (attempt >= retries || result.unavailable) {
        ended({
          ok: false,
          ...(result.unavailable ? { note: "could not judge" } : {}),
        });
        const failure: GateFailure = {
          gate: gate.name,
          why: attempt
            ? `${result.why}, and again on ${attempt} retr${
                attempt === 1 ? "y" : "ies"
              }`
            : result.why,
          detail: result.detail,
          output: result.output,
          ...(result.unavailable ? { unavailable: true as const } : {}),
        };
        if (!ctx.keepGoing) return stop(failure);
        failures.push(failure);
        break;
      }
    }
  }
  return verdict();
}
