#!/usr/bin/env bun
/**
 * Drive a whole plan's worth of slices from one command.
 *
 *   azelf run --help      # every flag; the text is USAGE in slice-run-usage.ts
 *
 * Inside a finished slice, run ./scripts/slice-done.sh — this then re-runs the
 * gates, lands it, closes the ticket, and starts whatever that unblocked.
 *
 * WHY THIS EXISTS
 * ---------------
 * `to-tickets` produces a set of tickets with real blocking edges on GitHub,
 * and `slice-session.sh` runs exactly one of them. Between those two sits a
 * job nobody wants to do by hand: work out which tickets are runnable right
 * now, open that many terminals, and then keep noticing — for as long as the
 * plan takes — that landing one has unblocked two more.
 *
 * This is that middle. It reads the edges from GitHub, prints the tree, tells
 * you how wide the plan actually is, and then keeps a set of slice sessions
 * running until every ticket is closed.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * --------------------------------
 * It never decides that a slice is FINISHED. docs/adr/0001 chose semi-manual
 * orchestration over sandcastle's headless run-and-auto-merge, because this
 * repo has a git-race history and a Supabase project with no PITR, and that
 * decision stands where it matters: an agent can leave a branch committed,
 * clean and gate-green while the ticket is half-built, and no automated check
 * can tell the difference. A human says so, by running slice-done.sh.
 *
 * What it does do, once you have said so, is the clerical half: re-run the
 * gates independently, fast-forward master, push, remove the worktree, close
 * the ticket, and start whatever that unblocked. "The agent said its gates
 * were green" is not a check, so this runs them again itself before landing —
 * the cost of a bad land is paid by every slice built on top of it.
 *
 * The practical consequence, worth knowing before you leave it running: the
 * loop cannot advance on its own. Walk away with three sessions open and mark
 * none of them done, and it waits forever, correctly.
 *
 * TERMINAL
 * --------
 * How a prepped worktree becomes an open session is the launcher's business
 * (scripts/slice-launcher.ts), named in slice.config.ts. `manual` — print the
 * command per slice, open nothing — is what a project has until it names
 * one, and it is the fallback here whenever the configured launcher cannot
 * run: it is the one path that cannot fail. `warp` opens tabs in this window
 * through the `.slice-autostart` marker and the shell hook that consumes it
 * (scripts/slice-autostart.sh), or a new window when the hook is not
 * installed — detected in the rc file of $SHELL, never assumed, because a
 * missing hook would otherwise be three tabs silently sitting at a prompt.
 * `tmux` opens windows that carry the command themselves.
 *
 * Two things the launcher decides reach into this file: its grace window
 * (how long "launched but no .slice-live yet" is normal, which is also what
 * the "never came up" report keys off), and whether it starts sessions by
 * command or by marker — which slice-session.sh reads through the shell
 * bridge to decide whether to park flags for the hook.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
// Reading GitHub Actions after a land (afterLandCi), as ciRuns does before it.
import {
  ghRepoOf,
  listRuns,
  listRunsArgv,
  newestPerWorkflow,
  whyNotStarted,
} from "./slice-ci";
// Every project-specific value — the base branch, the branch and worktree
// naming, the ready label — comes from slice.config.ts through here. See that
// file; nothing below should grow a literal back.
import {
  agent,
  branchFor,
  config,
  configPath,
  defaultEffort,
  installTimeoutMinutes,
  isTicketId,
  landGatesAtOnce,
  launcher as configuredLauncher,
  minFreeDiskGb,
  quietAfterMinutes,
  ref,
  repoName,
  repoRoot,
  reviewEffort,
  reviewReadDirs,
  terminalSafe,
  ticketFromBranch,
  tracker,
  worktreeFor,
} from "./slice-config";
// The effort level of a ticket's sessions, and the record of what each cost.
import {
  type Kept,
  type Row,
  addRow,
  decideEffort,
  effortRow,
  effortWords,
  freshlyKept,
  raisedAfter,
  readKept,
  whence,
  writeKept,
} from "./slice-effort";
// The gates themselves are in slice.config.ts too, as three shapes from
// slice-gates.ts; this file only runs them. See that file for the read-only
// contract every gate is held to.
import {
  type Flaky,
  type Gate,
  type GateEnd,
  type GateFailure,
  gateApplies,
  gateLabel,
  gateLine,
  runGates,
} from "./slice-gates";
// Worktrees held for work by hand, which nothing here lands, relaunches or
// rebases; see noteHolds.
import {
  HOLD_NOTE,
  type Hold,
  SESSION_HOLDER,
  canonicalPath,
  describeHold,
  holdOf,
  holdReason,
  locks,
  releaseCommand,
} from "./slice-hold";
import {
  INSTALL_MANIFESTS,
  INSTALL_TIMED_OUT,
  PREP_BASE_STALE,
  frozenBun,
  installFor,
  installName,
  minutesText,
  saysLockfileIsStale,
} from "./slice-install";
// The launcher is picked below, in the launching section; `manual` is
// imported here because it is the fallback as well as the default.
import {
  type Launcher,
  type Session,
  manual,
  shellLine,
} from "./slice-launcher";
// One gate run per repo at a time, across dispatchers; see gatesPass. And so many
// lands' gates at once on this machine; see takeGateSlot.
import {
  type Owner,
  acquire,
  formatOwner,
  isRunning,
  nextLandDir,
  parseOwner,
  processStart,
  readOwner,
  release,
  tryTake,
  tryTakeGateSlot,
} from "./slice-lock";
// The pure half of the overlap report; the git that feeds it is below, in the
// overlap section, because only this file knows where a slice's branch is.
import {
  type NumberClash,
  type Overlap,
  findNumberClashes,
  findOverlaps,
  ignores,
  numberClashes,
} from "./slice-overlap";
import { type ParResult, spawnFailure } from "./slice-par";
import { keepReports } from "./slice-report";
// Same split again: whether a conflict resolution may proceed is a decision
// over facts and lives there; reading those facts out of a worktree is here.
import {
  type ResolutionState,
  droppedFiles,
  hasConflictMarkers,
  heldIndexLock,
  irreconcilable,
  resolutionProblem,
  stopProblem,
} from "./slice-resolve";
// The flags, and the text `--help` prints: a module of its own so bin/azelf.ts
// can print it where there is no slice.config.ts for this file to load.
import { USAGE, VALUE_FLAGS, unknownFlag, wantsHelp } from "./slice-run-usage";
// How far the last start of a slice's session got; see noteStarts.
import {
  endedWellAt,
  forgetStart,
  howItEnded,
  lastStart,
  prepSaid,
} from "./slice-start";
// What a project's own `startCheck` answered; the asking is a process of its own.
import {
  type StartAnswer,
  type StartRefusal,
  printable,
  refusalLine,
  refusalRest,
  startCheckTimeoutMs,
} from "./slice-start-check";
// Which runs are going in this repo, and what another process asks of one.
import {
  READS,
  type Run,
  askFirst,
  askToDrain,
  drainAsked,
  dropRequests,
  liveRuns,
  sweepRequests,
  takeDrainBack,
  takeFirsts,
} from "./slice-steer";
// And the tracker: every ticket and every blocking edge below is read through
// `tracker`, never through gh directly. Ids are strings the tracker defines
// (`ref` writes one the way that tracker does — `#3`, or `ENG-3`); see
// slice-tracker.ts for the contract, and for why closing is what unblocks.
import {
  type Epic,
  type TicketId,
  type TicketInfo,
  blockerLine,
  bodyOnlyBlockers,
  compareIds,
  errorLine,
  findEpics,
  isTrackerUnavailable,
  openBlockers,
  parentFromBody,
  ticketBrief,
  ticketText,
} from "./slice-tracker";
// Whether a session's transcript ends on an API error, and what identifies one,
// and what the sessions and reviews of a slice used.
import {
  type ApiError,
  REVIEW_OPENING,
  endedOnApiError,
  tokensIn,
  toldSince,
} from "./slice-transcript";
// How many sessions in a row left without finishing, or crashed; see noteUnfinished
// and noteCrashes.
import {
  type Crashes,
  MAX_CRASHES,
  MAX_UNFINISHED,
  crashesOf,
  howItCrashed,
  restartUnfinishedCount,
  setCrashCount,
  unfinishedSessions,
} from "./slice-unfinished";
// Which azelf this is, read again every round: see the version check below.
import { installedVersion, ownRoot } from "./slice-version";

// NOT named `base`: reviewPlan already takes a `base` parameter — the commit
// the run started from — and a module const of the same name would be shadowed
// there in the one function that uses both.
const baseBranch = config.baseBranch;

/** The config file's mtime, or null when it cannot be read. */
function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}
// Read as early as this module can: the import above is when the config was
// read, and an edit after it is one this run does not see. See noteConfigChange.
let configSeenAt = mtimeOf(configPath);
/** The config's path as the preamble and the change note print it. */
const shownConfigPath = (() => {
  const rel = relative(repoRoot, configPath);
  return rel.startsWith("..") || isAbsolute(rel) ? configPath : rel;
})();

// ─── arguments ────────────────────────────────────────────────────────────
// Parsed up here, not down in main: the launch helpers below close over
// `sessionFlags`, and a const declared after its user only works by accident
// of call order.
// Everything after `--` is `--on-base`'s command, and none of it is ours: a
// `-q` there is not an unknown flag, and a `12` is not a ticket.
const dashes = process.argv.indexOf("--", 2);
const argv = process.argv.slice(2, dashes < 0 ? undefined : dashes);
const onBaseCommand = dashes < 0 ? [] : process.argv.slice(dashes + 1);
const flag = (name: string) => argv.includes(name);
const value = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

// Before anything reads a flag: --retry, the tracker and the plan all come
// after this, so a mistyped flag costs nothing but the message.
if (wantsHelp(argv)) {
  console.log(USAGE);
  process.exit(0);
}
const unknown = unknownFlag(argv);
if (unknown !== null) {
  console.error(`unknown flag ${unknown} — azelf run --help lists them`);
  process.exit(64);
}

// Passed straight through to slice-session.sh, whose defaults these mirror —
// autostart in particular (a tab that opens and then waits to be told the same
// thing eight times is not one command).
const sessionFlags = [
  ...(flag("--no-start") ? ["--no-start"] : []),
  // --auto is a promise that the loop progresses without a human, and it
  // cannot keep that promise on its own: nothing else tells the agent to run
  // slice-done.sh, and without that marker there is nothing to land against.
  // --self-land asks the slice to mark itself done and exit. Only under
  // --auto, which is where that judgement was already made.
  //
  // The "and exit" half is a request an agent is free to ignore, and usually
  // does. That is slice-done.sh's problem, not this flag's: it clears the
  // liveness marker itself, so the slot frees whether or not the REPL closes.
  ...(flag("--auto") ? ["--self-land"] : []),
];

// Declared up here for the same reason as sessionFlags: reviewSlice closes
// over these, and a const declared after its user only works by accident of
// call order. Review is MANDATORY under --auto (nothing else is reading the
// diff) and opt-in otherwise, where a human ran slice-done.sh having looked.
// It only ever blocks a land under --auto, for that same reason.
const reviewEnabled =
  !flag("--no-review") && (flag("--auto") || flag("--review"));
const reviewBlocks = flag("--auto");
// This run has no CI: every gate that waits for it (`landOnly`, which only
// `ciRuns` makes) is skipped, and each land it would have judged is noted in
// .slice-reviews/landed-without-ci.md. For an account out of Actions minutes,
// and for a CI that costs a run per land. A flag and not a config edit,
// because the config is read once (see noteConfigChange), and because it goes
// into the resume command by itself.
const noCi = flag("--no-ci");
// Slices whose rebase an agent resolved in this run. Their spec review blocks
// even without --auto: the human who ran slice-done.sh released the slice's
// code, and the resolution was written after that.
const resolvedByAgent = new Set<TicketId>();

// ─── shelling out ─────────────────────────────────────────────────────────

function run(
  cmd: string[],
  opts: {
    inherit?: boolean;
    allowFail?: boolean;
    cwd?: string;
    timeoutMs?: number;
    /** Added to this process's environment, not in place of it. */
    env?: Record<string, string>;
    /** Given to the command on stdin. */
    input?: string;
    /**
     * stdout and stderr as one stream, in the order they were written. Without
     * it `out` is all of stdout and then all of stderr, and the last line of
     * a green `bun run test` is the `$ vitest run` bun wrote first.
     */
    inOrder?: boolean;
  } = {},
): { ok: boolean; out: string; status: number | null } {
  // `exec`, so the status and the signal are the command's own.
  const [bin, ...args] = opts.inOrder
    ? ["sh", "-c", 'exec "$@" 2>&1', "sh", ...cmd]
    : cmd;
  // git's messages are matched on, and git translates them: a German one says
  // neither "unknown option" nor "the remote end hung up". Not `LC_ALL=C`,
  // which would also change the charset for the project's own hooks.
  const env = { ...(cmd[0] === "git" ? { LANGUAGE: "en" } : {}), ...opts.env };
  let proc: ReturnType<typeof spawnSync>;
  try {
    proc = spawnSync(bin as string, args, {
      cwd: opts.cwd ?? repoRoot,
      stdio: opts.inherit ? "inherit" : "pipe",
      encoding: "utf8",
      timeout: opts.timeoutMs,
      input: opts.input,
      env: { ...process.env, ...env },
      // Default is 1MB, which a full-branch `git diff` or a long tsc run can
      // exceed — and spawnSync signals that by TRUNCATING and setting an error,
      // so the failure would look like a gate result rather than a buffer limit.
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    // An argument spawnSync cannot pass at all — a NUL is the one seen — is
    // THROWN, not returned. On consumer-a that took the whole run down from
    // inside a spec review. Under allowFail it fails this one call instead.
    if (!opts.allowFail) throw e;
    return { ok: false, out: spawnFailure(e), status: null };
  }
  // tsc's output goes to stdout, biome's to stderr, git splits across both —
  // so callers that grep the result need them joined, not just stdout. And
  // the reason spawnSync gave, when it gave one: a missing binary, an argument
  // list over the limit, a timeout. Without it `out` is empty and says nothing.
  const out = [
    opts.inherit ? "" : `${proc.stdout ?? ""}${proc.stderr ?? ""}`.trim(),
    proc.error ? spawnFailure(proc.error) : "",
  ]
    .filter(Boolean)
    .join("\n");
  // Ctrl-C reaches every process in the terminal's foreground group, so a
  // gate or a resolver that died of SIGINT is the person stopping the run.
  // Noted here, synchronously: the handler below runs only when the round
  // next yields, and the rest of the round must not open a tab first.
  if (
    watchingSignals &&
    (proc.signal === "SIGINT" || proc.signal === "SIGTERM")
  ) {
    noteStopSignal(proc.signal);
  }
  const ok = proc.status === 0;
  if (!ok && !opts.allowFail) {
    throw new Error(`${cmd.join(" ")} failed:\n${out}`);
  }
  return { ok, out, status: proc.status ?? null };
}

/**
 * The signal that is stopping this run, once one has arrived. A run stopped
 * by SIGINT or SIGTERM used to end where it stood: no parked list, no
 * "waiting for you", no resume command, and no release of its ticket claims,
 * because the `exit` handler does not run on a signal left to its default.
 * Now the first signal ends the round's sleep and leaves through the normal
 * ending; a second one exits at once.
 *
 * What a handler cannot do: run while a child holds this process in
 * `spawnSync`. Under Ctrl-C that is moot — the child got the SIGINT too and
 * is gone, and `run()` notes it on the way out. A `kill` sent to this process
 * alone waits for the gate or resolver in progress to finish.
 *
 * Watched from the first round on (`watchSignals`). Before it nothing has
 * started, and Ctrl-C while the plan is read ends the process as it always
 * did.
 */
let stoppedBy: "SIGINT" | "SIGTERM" | null = null;
/** Ends the sleep between rounds early; set only while sleeping. */
let wakeFromSleep: (() => void) | null = null;

function noteStopSignal(sig: "SIGINT" | "SIGTERM"): void {
  if (stoppedBy) return;
  stoppedBy = sig;
  console.log(
    `\n  ${sig} — stopping after this round. Sessions keep running in their tabs. ${sig} again quits at once.`,
  );
  wakeFromSleep?.();
}

const onStopSignal = {
  SIGINT: () => stopSignalArrived("SIGINT"),
  SIGTERM: () => stopSignalArrived("SIGTERM"),
};
function stopSignalArrived(sig: "SIGINT" | "SIGTERM"): void {
  // The second one: the person meant it. `process.exit` still runs the
  // `exit` handlers, so the claims are released either way.
  if (stoppedBy) process.exit(sig === "SIGINT" ? 130 : 143);
  noteStopSignal(sig);
}
let watchingSignals = false;
function watchSignals(on: boolean): void {
  if (on === watchingSignals) return;
  watchingSignals = on;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    if (on) process.on(sig, onStopSignal[sig]);
    else process.off(sig, onStopSignal[sig]);
  }
}

/**
 * `prompt()` with Ctrl-C as it was. The prompt reads stdin synchronously, so
 * a handler installed above never runs during it, and Ctrl-C at "proceed?"
 * did nothing until Enter. Without a listener the signal has its default
 * again and ends the process, which at a question is what Ctrl-C means.
 */
function ask(question: string): string | null {
  const was = watchingSignals;
  watchSignals(false);
  try {
    return prompt(question);
  } finally {
    watchSignals(was);
  }
}

// ─── the graph ────────────────────────────────────────────────────────────

type Ticket = {
  id: TicketId;
  title: string;
  open: boolean;
  /** Blockers, restricted to tickets in this run's set. */
  blockedBy: TicketId[];
  /**
   * Blockers outside the set — reported, never scheduled around silently. A
   * blocker in another repo is one too, under an id `isTicketId` refuses.
   */
  foreignBlockers: TicketId[];
  wave: number;
  /** Carries `exclusiveLockLabel`: scheduled one at a time, see `runnable`. */
  exclusive: boolean;
  /** Carries `humanLabel`: a person's ticket, never dispatched. */
  human: boolean;
  /** Carries `readyLabel`, as last read. Off during the run is `paused`. */
  ready: boolean;
  /** The subset of `foreignBlockers` that carry `humanLabel`. */
  foreignHuman: TicketId[];
  /** What its `effort:` labels say, as last read. Empty without `effort`. */
  effort: string[];
};

/**
 * A ticket whose body names blockers the tracker has no edge for.
 *
 * Kept apart from `Ticket.blockedBy` on purpose: these are NOT scheduled on.
 * The plan runs on the tracker's edges, and a body is prose that was true when
 * someone wrote it. Promoting a claim to an edge is a decision with a flag
 * attached (`--sync-edges`), never a side effect of reading the plan. What
 * the claim does do is stop the dispatch until someone has decided
 * (`refuseOverBodyBlockers`). Closed blockers never get here.
 */
type MissingEdge = {
  id: TicketId;
  blockers: TicketId[];
  /** The subset of `blockers` the tracker could not read: a typo, usually. */
  unreadable: TicketId[];
  /** The body line each blocker was read from, for the refusal to quote. */
  readFrom: Map<TicketId, string>;
};

/**
 * Blockers whose ticket is already closed are dropped: the tracker clears a
 * blocking edge on close, and so must the plan, or a finished wave keeps
 * blocking the next one forever.
 *
 * Only the forward edges are read (`tracker.blockers`), and the reverse ones
 * are derived from them by assignWaves and printTree — that is the one
 * direction every tracker can answer; see slice-tracker.ts. Who waits in another
 * repo is asked after the plan is read, for the order alone (`askWhoWaits`).
 */
function loadTickets(
  explicit: TicketId[],
  parent?: TicketId,
): {
  tickets: Ticket[];
  /** Parents left out of a bare run. Empty when ids were named. */
  epics: Epic[];
  /** Parents that run anyway, because they were named. */
  namedEpics: Epic[];
  /** Named tickets without the ready label, and without `humanLabel`. */
  unlabelled: TicketId[];
  missingEdges: MissingEdge[];
} {
  // One fetch per ticket, however many readers want the text: findEpics reads
  // every body for `## Parent` and the edge check below reads the same bodies
  // for `## Blocked by`. Uncached that is two round trips per ticket to ask two
  // questions about one string, and plan time is already two calls a ticket.
  const { body, get } = trackerReads();

  const ready = explicit.length
    ? explicit
    : tracker.listReady(config.readyLabel);
  const ids = parent === undefined ? ready : readyUnder(parent, ready, body);

  if (ids.length === 0) {
    return {
      tickets: [],
      epics: [],
      namedEpics: [],
      unlabelled: [],
      missingEdges: [],
    };
  }

  // The hierarchy is read for explicit ids too, but only a bare run excludes
  // on it. Explicit ids are the user's own answer and override the plan, here
  // as everywhere else, which is what makes the exclusion recoverable rather
  // than a dead end: `azelf run 17` runs #17. It used to run it without a
  // word, and a spec named among its own tickets then opened a session on the
  // whole spec; now the plan says what was overridden (`printNamed`).
  const found = findEpics(ids, {
    idPattern: tracker.idPattern,
    idAfter: tracker.idAfter?.bind(tracker),
    body,
    children: tracker.children?.bind(tracker),
    parentClaims: tracker.parentClaims?.bind(tracker),
    state: (id) => get(id).state,
  });
  const epics = explicit.length ? [] : found;
  const excluded = new Set(epics.map((e) => e.id));
  const runnable = ids.filter((id) => !excluded.has(id));
  const inSet = new Set(runnable);

  const tickets: Ticket[] = [];
  const missingEdges: MissingEdge[] = [];
  const unlabelled: TicketId[] = [];
  for (const id of runnable) {
    const { ticket, missing } = planTicket(id, inSet, body, get);
    if (explicit.length && !ticket.human && !ticket.ready) {
      unlabelled.push(id);
    }
    if (missing) missingEdges.push(missing);
    tickets.push(ticket);
  }
  return {
    tickets,
    epics,
    namedEpics: explicit.length ? found : [],
    unlabelled,
    missingEdges,
  };
}

/** Cached `tracker.body` and `tracker.get`, for one read of the plan. */
function trackerReads(): {
  body: (id: TicketId) => string;
  get: (id: TicketId) => TicketInfo;
} {
  const bodies = new Map<TicketId, string>();
  const metas = new Map<TicketId, TicketInfo>();
  return {
    body: (id) => {
      const hit = bodies.get(id);
      if (hit !== undefined) return hit;
      const text = tracker.body(id);
      bodies.set(id, text);
      return text;
    },
    // Cached for the same reason: a child's state is asked for by findEpics
    // and the ticket itself is read again by planTicket.
    get: (id) => {
      const hit = metas.get(id);
      if (hit) return hit;
      const meta = tracker.get(id);
      metas.set(id, meta);
      return meta;
    },
  };
}

/**
 * The ids of `ready` under `parent`, for `--parent`: the tracker's own children
 * of it, and the tickets whose `## Parent` section names it — what "parent"
 * means everywhere else here (findEpics). Never the parent itself. A body is
 * read only for a ticket the tracker does not already list as a child.
 */
function readyUnder(
  parent: TicketId,
  ready: TicketId[],
  body: (id: TicketId) => string,
): TicketId[] {
  const native = new Set(tracker.children?.(parent) ?? []);
  return ready.filter(
    (id) =>
      id !== parent &&
      (native.has(id) || parentFromBody(body(id), tracker) === parent),
  );
}

const effortOn = (meta: TicketInfo): string[] =>
  defaultEffort ? effortWords(meta.labels).map(terminalSafe) : [];

const isHumanTicket = (meta: TicketInfo): boolean =>
  config.humanLabel !== undefined && meta.labels.includes(config.humanLabel);

/**
 * One ticket of the plan: its blockers inside `inSet` and outside it, and the
 * ones only its body names. The plan builds every ticket with it, and so does
 * a child that joins a `--parent` run (joinChildren).
 */
function planTicket(
  id: TicketId,
  inSet: Set<TicketId>,
  body: (id: TicketId) => string,
  get: (id: TicketId) => TicketInfo,
): { ticket: Ticket; missing: MissingEdge | null } {
  const lockLabel = config.exclusiveLockLabel;
  const meta = get(id);
  const human = isHumanTicket(meta);
  const declared = tracker.blockers(id);
  const stillBlocking = openBlockers(declared);
  // Against the FULL blocker list, closed ones included — an edge the plan
  // has already worked through is recorded, not missing. Unlike the epic
  // check this runs for explicit ids too: naming ids says which tickets to
  // run, not which edges exist, and the waves below are built from edges
  // either way.
  //
  // A claimed blocker that is closed blocks nothing and is dropped. One the
  // tracker cannot read is kept, and marked: a typo in a body should be
  // seen, not swallowed.
  const unreadable: TicketId[] = [];
  const claimed = bodyOnlyBlockers(
    body(id),
    declared,
    tracker,
    id,
    (blocker) => {
      try {
        return get(blocker).state;
      } catch {
        unreadable.push(blocker);
        return undefined;
      }
    },
  );
  let missing: MissingEdge | null = null;
  if (claimed.length > 0) {
    const readFrom = new Map<TicketId, string>();
    for (const b of claimed) {
      const line = blockerLine(body(id), b, tracker);
      if (line !== null) readFrom.set(b, line);
    }
    missing = { id, blockers: claimed, unreadable, readFrom };
  }
  const foreignBlockers = stillBlocking
    .filter((b) => !inSet.has(b.id))
    .map((b) => b.id);
  const ticket: Ticket = {
    id,
    title: meta.title,
    open: meta.state === "open",
    blockedBy: stillBlocking.filter((b) => inSet.has(b.id)).map((b) => b.id),
    foreignBlockers,
    wave: 0,
    exclusive: lockLabel !== undefined && meta.labels.includes(lockLabel),
    human,
    ready: meta.labels.includes(config.readyLabel),
    effort: effortOn(meta),
    // Read only to say what the wait is for. One that cannot be read holds
    // all the same: it is still an open blocker.
    foreignHuman: foreignBlockers.filter((b) => {
      try {
        return isHumanTicket(get(b));
      } catch {
        return false;
      }
    }),
  };
  return { ticket, missing };
}

/** "#47 #48 #49, 1 open" or "#47 #48 #49, all closed". */
function childrenOf(e: Epic): string {
  return `${e.children.map(ref).join(" ")}, ${
    e.openChildren.length ? `${e.openChildren.length} open` : "all closed"
  }`;
}

/**
 * Why a ticket was left out, and how to overrule it.
 *
 * The override line is load-bearing. An exclusion the tool will not explain and
 * cannot be argued with is worse than the collision it prevents: the ticket
 * simply vanishes from the plan and the next question is "why is nothing
 * running for #17".
 */
function printEpics(epics: Epic[]): void {
  for (const e of epics) {
    console.log("");
    if (e.openChildren.length > 0) {
      console.log(
        `  ⚠ ${ref(e.id)} excluded — named as Parent by ${e.children
          .map(ref)
          .join(" ")} (${e.openChildren.length} open)`,
      );
      console.log(
        "     An epic closes when its children close; it is not a slice.",
      );
    } else {
      // The children left the ready set as they landed, and the parent kept
      // its label. Nothing is wrong with the plan; the tracker needs tidying.
      const n = e.children.length;
      console.log(
        `  ⚠ ${ref(e.id)} excluded — ${
          n === 1
            ? "its one child is closed"
            : `its ${n} children are all closed`
        }. Close it, or remove ${config.readyLabel}.`,
      );
    }
    console.log(`     Run it anyway with: azelf run ${e.id}`);
  }
}

/**
 * What naming ids overrode. Explicit ids win over the hierarchy and the ready
 * label, and they should, but not silently: `azelf run 2 4 5` on five
 * unlabelled tickets used to read exactly like a plan the tracker agreed with.
 *
 * Printed after the waves, next to the `proceed?` prompt, because that is
 * where the decision to go ahead is made.
 */
function printNamed(
  namedEpics: Epic[],
  unlabelled: TicketId[],
  tickets: Ticket[],
): void {
  const held = tickets.filter((t) => t.human && t.open);
  if (namedEpics.length === 0 && unlabelled.length === 0 && !held.length) {
    return;
  }
  console.log("");
  for (const e of namedEpics) {
    console.log(
      `  ⚠ ${ref(e.id)} is a parent (${childrenOf(
        e,
      )}) — running it as a slice because you named it`,
    );
  }
  if (unlabelled.length > 0) {
    console.log(
      `  ⚠ not labelled ${config.readyLabel}: ${unlabelled
        .map(ref)
        .join(" ")} — running ${
        unlabelled.length === 1 ? "it" : "them"
      } because you named ${unlabelled.length === 1 ? "it" : "them"}`,
    );
  }
  // Named or not: a person's ticket is not an agent's, whoever asked.
  for (const h of held) {
    const waiting = tickets
      .filter((t) => t.open && t.blockedBy.includes(h.id))
      .map((t) => ref(t.id));
    console.log(
      `  ⚠ ${ref(h.id)} is labelled ${config.humanLabel} — not starting it${
        waiting.length
          ? `; ${waiting.join(", ")} ${
              waiting.length === 1 ? "waits" : "wait"
            } until it is closed`
          : ""
      }`,
    );
  }
}

/**
 * What the bodies claim and the tracker does not know, and what that does to
 * the run.
 *
 * The plan is never changed by it. Most of these are not mistakes: a body
 * saying "blocked by #19" often means "read #19 first", and the ticket that
 * prompted the first version of this said in so many words that it "reads best
 * after #19 … but does not depend on it". Scheduling on that sentence would
 * delay a slice by a whole wave for a reading order.
 *
 * It used to be a note below the waves and nothing more, and that was too
 * little: three tickets filed with `## Blocked by #81` and no edge were planned
 * into wave 1 beside #81, and a note is not read by a run started with `-y`.
 * So azelf still does not guess, but it now asks: a dispatch stops (see
 * `refuseOverBodyBlockers`) until the edges are recorded or the claim is
 * waved through with `--ignore-body-blockers`. Refusing costs one command,
 * once, and after `--sync-edges` the tracker is right for every later run.
 *
 * Under each line is the body line the id was read from: "#99" alone does not
 * say whether the body meant it, and the quote lets the reader decide without
 * opening the ticket.
 *
 * `ignored` is that flag: the lines are then a note, as they always were.
 */
function printMissingEdges(
  missing: MissingEdge[],
  tickets: Ticket[],
  ignored: boolean,
): void {
  if (missing.length === 0) return;
  const waveOf = new Map(tickets.map((t) => [t.id, t.wave]));
  const where = (m: MissingEdge, b: TicketId): string => {
    const wave = waveOf.get(b);
    if (wave !== undefined) return `in this run, wave ${wave + 1}`;
    return m.unreadable.includes(b)
      ? `not readable on ${tracker.name}`
      : "open, not in this run";
  };
  console.log("");
  for (const m of missing) {
    for (const b of m.blockers) {
      console.log(
        `  ${ignored ? "ℹ" : "✗"} ${ref(
          m.id,
        )}'s body says it is blocked by ${ref(b)} (${where(m, b)}). ${
          tracker.name
        } has no edge.`,
      );
      const line = m.readFrom.get(b);
      if (line !== undefined)
        console.log(`      read from: ${quoteLine(line)}`);
    }
  }
  if (ignored) {
    console.log(
      "     Running as planned (--ignore-body-blockers): edges are scheduled on, prose is not.",
    );
  }
}

/** A body line in quotes, cut at 120 characters: a paragraph is one line. */
function quoteLine(line: string): string {
  return JSON.stringify(line.length > 120 ? `${line.slice(0, 119)}…` : line);
}

/**
 * The two ways past a body-only blocker, and for a dispatch the exit.
 *
 * `--plan` prints the same lines and exits 0: reading a plan is how this is
 * found, and a plan that failed would be a plan nobody could read in a script.
 * A dispatch exits 1 before `proceed?`, with `-y` as much as without, because
 * `-y` is exactly the run in which nobody reads the note.
 */
function refuseOverBodyBlockers(dispatching: boolean): void {
  // The run's own arguments, so the second command can be pasted as it is.
  const rest = argv.filter((a) => a !== "--plan").join(" ");
  const ids = explicit.join(" ");
  console.log("");
  console.log(
    dispatching
      ? "not dispatching: the plan above would start a ticket beside its claimed blocker."
      : "a dispatch of this plan stops here: it would start a ticket beside its claimed blocker.",
  );
  console.log(
    `  record the edges:  azelf run --sync-edges -y${ids ? ` ${ids}` : ""}`,
  );
  console.log(
    `  or run as planned: azelf run --ignore-body-blockers${
      rest ? ` ${rest}` : ""
    }`,
  );
  if (dispatching) process.exit(1);
}

/**
 * The base branch against origin's, said before anything is cut. A slice is
 * cut from local `baseBranch` when it is ahead (see slice-session.sh), and the
 * first land pushes those commits; neither was printed anywhere, and a run
 * once cut a ticket without two local commits it needed. Ahead: which
 * commits. Diverged: no land could push, so a dispatch stops here. Behind or
 * level: nothing. No `origin` at all: nothing either, there is nothing to
 * push to.
 */
function noteBaseAgainstOrigin(dispatching: boolean): void {
  if (!hasOrigin()) return;
  fetchOriginBase("comparing against the last fetch");
  const { ahead, behind } = baseAgainstOrigin();
  if (ahead === 0) return;
  if (behind > 0) {
    console.log(
      `\n  ✗ ${baseBranch} and origin/${baseBranch} have diverged (${ahead} and ${behind} commits), so no land could push. Pull or rebase ${baseBranch} first.`,
    );
    if (dispatching) {
      console.log(
        `\nnot dispatching: ${baseBranch} and origin/${baseBranch} have diverged.`,
      );
      process.exit(1);
    }
    return;
  }
  const subjects = run(
    [
      "git",
      "log",
      "--format=%h %s",
      "-n",
      "5",
      `refs/remotes/origin/${baseBranch}..refs/heads/${baseBranch}`,
    ],
    { allowFail: true },
  ).out;
  console.log(
    `\n  ℹ ${baseBranch} is ${ahead} commit${
      ahead === 1 ? "" : "s"
    } ahead of origin/${baseBranch}. Slices are cut from it, and the first land pushes ${
      ahead === 1 ? "it" : "them"
    }:`,
  );
  for (const line of subjects.split("\n").filter(Boolean)) {
    console.log(`      ${line}`);
  }
  if (ahead > 5) console.log(`      … and ${ahead - 5} more`);
}

function hasOrigin(): boolean {
  return run(["git", "remote", "get-url", "origin"], { allowFail: true }).ok;
}

/** A fetch of `origin/<base>` that failed has been said once this run. */
let fetchFailureNoted = false;

/**
 * Fetches `origin/<base>`. A fetch that fails leaves the last fetch in place
 * and is said once per run, not once per round: a run that has lost its
 * network for an hour says so once and goes on with what it has.
 */
function fetchOriginBase(then: string): boolean {
  const fetched = run(["git", "fetch", "-q", "origin", baseBranch], {
    allowFail: true,
  });
  if (fetched.ok) return true;
  if (!fetchFailureNoted) {
    console.log(
      `\n  couldn't fetch origin/${baseBranch} — ${then}: ${errorLine(
        fetched.out,
      )}`,
    );
    fetchFailureNoted = true;
  }
  return false;
}

/** The local base against the last fetch of origin's, as commit counts. */
function baseAgainstOrigin(): { ahead: number; behind: number } {
  const local = `refs/heads/${baseBranch}`;
  const remote = `refs/remotes/origin/${baseBranch}`;
  const count = (range: string) => {
    const r = run(["git", "rev-list", "--count", range], { allowFail: true });
    return r.ok ? Number(r.out) : 0;
  };
  return {
    ahead: count(`${remote}..${local}`),
    behind: count(`${local}..${remote}`),
  };
}

/** A sync that could not fast-forward has been said once this run. */
let syncRefusedNoted = false;

/**
 * The local base brought level with origin's: fetched, and fast-forwarded
 * onto `origin/<base>` when it is strictly behind. Called at the start and at
 * the start of every round, before the lands.
 *
 * This is the invariant everything after it leans on. The rebase target, the
 * changed-file list, the overlap report and the consumer's own gates all
 * read the LOCAL base, and before this nothing in a run ever moved it: the
 * start compared it against origin once and said nothing when it was merely
 * behind. On consumer-b a dispatcher clone nobody pulled by hand went stale
 * over a day of hand merges from another checkout — every slice was rebased
 * onto a base origin had left behind, every diff counted origin's commits as
 * the slice's own, and the land then refused all of them.
 *
 * Ahead or level is left alone: slices are cut from a local base that is
 * ahead, and the first land pushes it. Diverged is refused at the start
 * (`noteBaseAgainstOrigin`) and said once mid-run; nothing is parked for it,
 * because the next land says the same and parks the slice as a land.
 * Returns whether the base moved.
 */
function syncBaseWithOrigin(opts: { fetch?: boolean } = {}): boolean {
  if (!hasOrigin()) return false;
  if (opts.fetch !== false && !fetchOriginBase("working from the last fetch")) {
    return false;
  }
  const remote = `refs/remotes/origin/${baseBranch}`;
  if (
    !run(["git", "rev-parse", "--verify", "-q", remote], { allowFail: true }).ok
  ) {
    return false;
  }
  const { ahead, behind } = baseAgainstOrigin();
  if (behind === 0) return false;
  const say = (line: string) => {
    if (!syncRefusedNoted) console.log(`\n  ${line}`);
    syncRefusedNoted = true;
  };
  if (ahead > 0) {
    say(
      `✗ ${baseBranch} and origin/${baseBranch} have diverged (${ahead} and ${behind} commits) — no land can push until ${baseBranch} is pulled or rebased.`,
    );
    return false;
  }
  // The main checkout has the base checked out (slice-land.sh needs that
  // too), so the fast-forward moves the working tree with the ref.
  const on = run(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
    allowFail: true,
  }).out.trim();
  if (on !== baseBranch) {
    say(
      `${baseBranch} is ${behind} commit${
        behind === 1 ? "" : "s"
      } behind origin/${baseBranch} and not checked out in ${repoRoot} (${on} is) — not fast-forwarded. Check out ${baseBranch} there.`,
    );
    return false;
  }
  const ff = run(["git", "merge", "-q", "--ff-only", remote], {
    allowFail: true,
  });
  if (!ff.ok) {
    say(
      `couldn't fast-forward ${baseBranch} onto origin/${baseBranch} (${behind} commit${
        behind === 1 ? "" : "s"
      } behind) — uncommitted changes in the main checkout?: ${errorLine(
        ff.out,
      )}`,
    );
    return false;
  }
  const now = baseHead();
  console.log(
    `  ${baseBranch} was ${behind} commit${
      behind === 1 ? "" : "s"
    } behind origin/${baseBranch} — fast-forwarded onto it${
      now ? ` (now ${now.slice(0, 7)})` : ""
    }`,
  );
  return true;
}

/**
 * Write the claimed edges the tracker is missing, one confirmation for the lot.
 *
 * This is the only write azelf makes to a tracker that is not a close-on-land,
 * and it is the only one that changes what future runs schedule — so it is
 * opt-in, it prints every edge before writing any, and it stops afterwards
 * rather than running the plan it just invalidated.
 */
function syncEdges(missing: MissingEdge[], assumeYes: boolean): void {
  if (missing.length === 0) {
    console.log(
      `\nevery blocker named in a body is already an edge on ${tracker.name} — nothing to sync.`,
    );
    return;
  }
  // Bound once: the contract makes this optional, and a tracker without it can
  // still do everything else, so this is a refusal and not a crash.
  const addBlocker = tracker.addBlocker?.bind(tracker);
  if (!addBlocker) {
    console.error(
      `\n${tracker.name}'s adapter implements no addBlocker — azelf cannot write edges to it.`,
    );
    console.error(
      "       The discrepancies above are still real; record them in the tracker by hand.",
    );
    process.exit(1);
  }

  const total = missing.reduce((n, m) => n + m.blockers.length, 0);
  console.log("");
  console.log(
    `  ${total} edge${
      total === 1 ? "" : "s"
    } claimed by a body and missing from ${tracker.name}:`,
  );
  for (const m of missing) {
    for (const b of m.blockers)
      console.log(`    ${ref(m.id)} blocked by ${ref(b)}`);
  }
  console.log("");
  console.log(
    "  Writing these changes what every future run schedules: a blocked ticket",
  );
  console.log(
    "  drops a wave, and it stops being runnable until its blocker closes.",
  );
  if (!assumeYes) {
    // `null` is a prompt nobody could answer: no terminal on stdin.
    const answer = ask("\nwrite them? [y/N]");
    if (!/^y(es)?$/i.test((answer ?? "").trim())) {
      console.log(
        answer === null
          ? "stopped. Nothing was written. Confirm without a prompt with: azelf run --sync-edges -y"
          : "stopped. Nothing was written.",
      );
      return;
    }
  }

  console.log("");
  let wrote = 0;
  for (const m of missing) {
    for (const b of m.blockers) {
      try {
        addBlocker(m.id, b);
        wrote += 1;
        console.log(`  ✓ ${ref(m.id)} blocked by ${ref(b)}`);
      } catch (e) {
        // One bad edge must not cost the others. A body naming a ticket that
        // was renumbered or deleted is the ordinary case here, and failing the
        // whole sync on it would mean fixing the prose before any real edge
        // could be drawn.
        console.log(
          `  ✗ ${ref(m.id)} blocked by ${ref(b)}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    }
  }
  console.log("");
  console.log(
    `${wrote} of ${total} written. Run again to plan against the new graph.`,
  );
}

/**
 * Longest-path layering: a ticket sits one wave below its deepest blocker.
 * Throws on a cycle rather than looping — a cycle means the edges are wrong,
 * and quietly picking an order would hide that.
 */
function assignWaves(tickets: Ticket[]): void {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const settled = new Map<TicketId, number>();

  const depth = (n: TicketId, seen: Set<TicketId>): number => {
    if (settled.has(n)) return settled.get(n) as number;
    if (seen.has(n)) {
      throw new Error(
        `dependency cycle through ${ref(n)} — fix the blocking edges on ${
          tracker.name
        }`,
      );
    }
    const t = byId.get(n);
    if (!t) return 0;
    seen.add(n);
    const d = t.blockedBy.length
      ? 1 + Math.max(...t.blockedBy.map((b) => depth(b, seen)))
      : 0;
    seen.delete(n);
    settled.set(n, d);
    return d;
  };

  for (const t of tickets) t.wave = depth(t.id, new Set());
}

function printTree(tickets: Ticket[]): number {
  const waves = new Map<number, Ticket[]>();
  for (const t of tickets) {
    const list = waves.get(t.wave) ?? [];
    list.push(t);
    waves.set(t.wave, list);
  }
  const ordered = [...waves.keys()].sort((a, b) => a - b);

  console.log("");
  for (const w of ordered) {
    const inWave = (waves.get(w) as Ticket[]).sort((a, b) =>
      compareIds(a.id, b.id),
    );
    const held = inWave.filter((t) => t.human && t.open).length;
    console.log(
      `  wave ${w + 1}  ${inWave.length} ticket${
        inWave.length === 1 ? "" : "s"
      }${held ? `, ${held} waiting on a human` : ""}${
        w === 0 ? "  (runnable now)" : ""
      }`,
    );
    for (const t of inWave) {
      const blockers = t.blockedBy.length
        ? `  ← blocked by ${t.blockedBy.map(ref).join(", ")}`
        : "";
      // This repo's tickets outside the set, and another repo's, which no
      // land here can close: one group each.
      const group = (ids: TicketId[], where: string) =>
        ids.length
          ? `  ← blocked by ${ids.map(ref).join(", ")} (${where}${
              ids.some((b) => t.foreignHuman.includes(b))
                ? ", waiting on a human"
                : ""
            })`
          : "";
      const foreign =
        group(t.foreignBlockers.filter(isTicketId), "outside this set") +
        group(
          t.foreignBlockers.filter((b) => !isTicketId(b)),
          "in another repo",
        );
      const done = t.open ? "" : "  ✓ closed";
      const label = t.exclusive ? `  [${config.exclusiveLockLabel}]` : "";
      const human = t.human && t.open ? "  [waiting on a human]" : "";
      let effort = "";
      if (defaultEffort && t.effort.length) {
        const { level, odd } = decideEffort(t.effort, defaultEffort);
        effort = `  [effort ${level}${odd ? `: ${odd}` : ""}]`;
      }
      console.log(
        `      ${ref(t.id)}  ${
          t.title
        }${label}${human}${effort}${blockers}${foreign}${done}`,
      );
    }
  }

  // Labelled tickets share one slot whatever their wave: two of them in one
  // wave would both reach `db-lock.sh claim`, and one would only be refused.
  const exclusive = tickets.filter((t) => t.exclusive && t.open);
  if (exclusive.length > 1) {
    console.log("");
    console.log(
      `  ${exclusive.map((t) => ref(t.id)).join(", ")} carry [${
        config.exclusiveLockLabel
      }] (exclusiveLockLabel): they run one at a time, in this order, whatever their wave says — each one touches ${config.exclusiveLockPaths.join(
        ", ",
      )}, and only one slice may hold the DB lock.`,
    );
  }

  const width = widestWave(tickets);
  console.log("");
  console.log(`  ${tickets.length} tickets, ${ordered.length} waves deep`);
  console.log(
    `  widest wave: ${width} — more than ${width} sessions can never help`,
  );
  return width;
}

/**
 * The widest wave is the most sessions that can ever be useful at once.
 * Running more than this cannot go faster; it only burns tokens on tickets
 * whose blockers haven't landed. A wave's labelled tickets count as one, and
 * a person's tickets as none: no session is ever opened for them.
 */
function widestWave(tickets: Ticket[]): number {
  const waves = new Map<number, Ticket[]>();
  for (const t of tickets) {
    if (t.human) continue;
    waves.set(t.wave, [...(waves.get(t.wave) ?? []), t]);
  }
  return Math.max(
    0,
    ...[...waves.values()].map((inWave) => {
      const labelled = inWave.filter((t) => t.exclusive).length;
      return inWave.length - labelled + Math.min(labelled, 1);
    }),
  );
}

// ─── scheduling state ─────────────────────────────────────────────────────

const LIVE_MARKER = ".slice-live";
const READY_MARKER = ".slice-ready-to-land";
/** Written by slice-finished.sh: the session's turn is over. See `waitingForYou`. */
const FINISHED_MARKER = ".slice-finished";

/**
 * Three different questions, which an earlier version answered with one check
 * and got wrong.
 *
 * "Does a worktree exist" is NOT "is a session running". A worktree that has
 * been prepped, or whose session you exited, still exists — so counting those
 * as running filled every slot with nothing and the dispatcher reported
 * "3 running" while launching nothing and opening no sessions.
 *
 *  - hasWorktree   — prepped. Decides whether a slice can be LANDED.
 *  - hasSession    — a session is actually open, via the `.slice-live` marker
 *                    slice-session.sh writes at launch, and the process it
 *                    names. Decides whether a SLOT is taken.
 *  - isReadyToLand — the slice said it is finished, via `.slice-ready-to-land`.
 *  - occupied      — hasSession, plus a grace window after we launched it but
 *                    before its shell has got as far as writing the marker.
 *                    Without it the next round would open a second session for
 *                    the same ticket. A slice that said done is past that: only
 *                    hasSession counts for it.
 *
 * The first two markers are mutually exclusive by construction: slice-done.sh
 * writes the done marker and clears the live one in the same breath, because
 * an agent that has finished routinely leaves its REPL open and the session
 * shell's EXIT trap therefore never runs. Declaring done is what ends a
 * session's claim on its worktree; leaving the REPL is not.
 */
const hasWorktree = (n: TicketId) => existsSync(worktreeFor(n));
const isReadyToLand = (n: TicketId) =>
  existsSync(join(worktreeFor(n), READY_MARKER));

/**
 * It tells `autoFinished` that the commits in the worktree are part of a ticket,
 * not the whole of one. Written here when a `.slice-live` turns out to name a
 * session that is gone. slice-session.sh writes it at each prep, and when an agent
 * ended with anything but 0, and deletes it right before the next agent opens.
 */
const INTERRUPTED_MARKER = ".slice-interrupted";
const wasInterrupted = (n: TicketId) =>
  existsSync(join(worktreeFor(n), INTERRUPTED_MARKER));

/**
 * `ps` answers per round, by ticket and pid: `occupied` is asked from several
 * filters in one round, and a process does not become a different one between
 * them. Cleared at the top of every round.
 */
const sessionAnswers = new Map<string, boolean>();

/**
 * Is `pid` still this ticket's session? It must be running, and its command
 * line must be slice-session.sh with the ticket as an argument. PIDs are
 * reused, and after a restart the number on a marker can belong to anything.
 *
 * `-ww`, because ps may otherwise cut the command to the terminal's width,
 * and the ticket id is at the end of a long path. When `ps` cannot run at all,
 * the answer is yes: a false "gone" opens a second session on top of a live
 * one, and a false "alive" only waits.
 */
function isSessionOf(n: TicketId, pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  const r = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
    encoding: "utf8",
  });
  if (r.error) return true;
  return runsSliceSession((r.stdout ?? "").trim(), n);
}

/** A command line of slice-session.sh with the ticket as one of its arguments. */
const runsSliceSession = (cmd: string, n: TicketId) =>
  cmd.includes("slice-session") && cmd.split(/\s+/).includes(n);

/**
 * `ps -ax` read once a round for `startingSession`, as pid and command line.
 * Null until a round asks; cleared with `sessionAnswers`.
 */
let processTable: { pid: number; cmd: string }[] | null = null;
const startingAnswers = new Map<TicketId, boolean>();

function readProcessTable(): { pid: number; cmd: string }[] {
  const r = spawnSync("ps", ["-ax", "-ww", "-o", "pid=,command="], {
    encoding: "utf8",
  });
  if (r.error || r.status !== 0) return [];
  return (r.stdout ?? "").split("\n").flatMap((line) => {
    const m = /^\s*([0-9]+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), cmd: m[2] as string }] : [];
  });
}

/** Where a process works: /proc on Linux, lsof on macOS. Null when neither says. */
function cwdOf(pid: number): string | null {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    // Not Linux, or gone.
  }
  const r = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  if (r.error || r.status !== 0) return null;
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("n"));
  return line ? line.slice(1) : null;
}

/**
 * Is a slice-session.sh for this ticket running in this repo, with or without
 * its marker? On consumer-b's Backend #227 the Mac slept right after a tab's
 * slice-session.sh started, before it wrote `.slice-live`. The dispatcher woke
 * sixteen minutes later by the wall clock, which runs on in sleep, found its
 * launch window long gone and no marker, and opened a second tab. A process
 * that has not claimed its slice yet is still a start on its way, however long
 * ago it began.
 *
 * The same words as `isSessionOf`, and the process must work in this repo's
 * main checkout or in this ticket's worktree: every launcher starts it in the
 * worktree, and it moves to the main checkout first thing. Projects on one
 * machine share ticket numbers, and another project's #40 must not hold this
 * one's.
 *
 * When `ps` or the directory cannot be read, the answer is no and the launch
 * window decides, as before. The opposite of `isSessionOf`'s rule, because a
 * second start is now refused at its claim (slice-session.sh, "Claim the
 * slice"): a wrong no costs a tab that is refused, and a wrong yes would hold
 * the ticket for as long as the other process runs.
 */
function startingSession(n: TicketId): boolean {
  const known = startingAnswers.get(n);
  if (known !== undefined) return known;
  processTable ??= readProcessTable();
  const here = [repoRoot, worktreeFor(n)].map(canonicalPath);
  const found = processTable.some(({ pid, cmd }) => {
    if (!runsSliceSession(cmd, n)) return false;
    const cwd = cwdOf(pid);
    if (cwd === null) return false;
    const at = canonicalPath(cwd);
    return here.some((dir) => at === dir || at.startsWith(`${dir}/`));
  });
  startingAnswers.set(n, found);
  return found;
}

/**
 * Is a session open in this slice's worktree? The marker is not enough on its
 * own. slice-session.sh clears it from an EXIT trap, and a crash, a restart or
 * a force-quit terminal never runs the trap. On consumer-a a restart left four
 * markers behind, the dispatcher counted four sessions that did not exist, and
 * none of those slices was relaunched until the markers were deleted by hand.
 *
 * So the pid on the marker's first line has to still be this slice's session.
 * That works because the session shell lives exactly as long as the session:
 * slice-session.sh never `exec`s the agent, since the trap is what clears the
 * marker. A marker with no readable pid counts as live, as every marker did
 * before; nothing has ever written one, and "gone" is the unsafe mistake.
 */
function hasSession(n: TicketId): boolean {
  const path = join(worktreeFor(n), LIVE_MARKER);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  const first = text.split("\n")[0]?.trim() ?? "";
  if (!/^[0-9]+$/.test(first)) return true;
  const key = `${n}:${first}`;
  let alive = sessionAnswers.get(key);
  if (alive === undefined) {
    alive = isSessionOf(n, Number(first));
    sessionAnswers.set(key, alive);
  }
  if (alive) return true;
  clearStaleSession(n, path, text, first);
  // Whatever is in the file now: a session that started a moment ago has
  // written its own marker, and that one is live.
  return existsSync(path);
}

/**
 * The pid of the session open in this slice's worktree, or null. `hasSession`
 * without its cleanup, for `azelf hold`, which only says what it found.
 */
function liveSession(n: TicketId): number | null {
  let first: string;
  try {
    first =
      readFileSync(join(worktreeFor(n), LIVE_MARKER), "utf8")
        .split("\n")[0]
        ?.trim() ?? "";
  } catch {
    return null;
  }
  const pid = Number(first);
  return /^[0-9]+$/.test(first) && isSessionOf(n, pid) ? pid : null;
}

/**
 * The marker is read again and deleted only if it has not changed, so a
 * session that started since it was first read keeps the one it wrote.
 * `.slice-interrupted` goes in its place, and the line is printed once,
 * because the marker it is about is gone after this.
 */
function clearStaleSession(
  n: TicketId,
  path: string,
  seen: string,
  pid: string,
): void {
  let now: string;
  try {
    now = readFileSync(path, "utf8");
  } catch {
    return;
  }
  if (now !== seen) return;
  rmSync(path, { force: true });
  writeFileSync(join(worktreeFor(n), INTERRUPTED_MARKER), `${pid}\n`);
  // Asked of git rather than `holds`, which is empty before the first round.
  // A slice that handed itself over and then lost its tab is the common case.
  const wt = worktreeFor(n);
  const held = holdOf(repoRoot, wt);
  console.log(
    `  ${ref(
      n,
    )}: its session (pid ${pid}) ended without clearing .slice-live — a crash, a restart, or a killed tab. Relaunching it${
      held ? ` after ${releaseCommand(n, wt, held)}` : ""
    }.`,
  );
}

/**
 * A fourth question, asked only when `exclusiveLockPaths` is set: did this
 * slice's session exit because `db-lock.sh claim` refused it?
 *
 * db-lock.sh writes `.slice-lock-wait` on a refusal inside a slice worktree
 * and clears it on a successful claim; slice-session.sh clears it at every
 * launch. While it is present AND the lock is still held, the slice is
 * neither finished nor runnable: under --auto its commits are the part of
 * the ticket that did not need the lock, not the ticket, and relaunching it
 * would open a session whose first act is to be refused again. Once the lock
 * frees it is runnable like any other prepped-but-idle worktree, and the
 * ordinary relaunch path picks it up.
 */
const LOCK_WAIT_MARKER = ".slice-lock-wait";
const isWaitingOnLock = (n: TicketId) =>
  existsSync(join(worktreeFor(n), LOCK_WAIT_MARKER));

/**
 * Is its session on the way to its agent? The marker of the wait before it is
 * still there then, because without it a start that fails would leave commits that
 * land as a finished ticket. Such a session waits for nothing: it takes its slot,
 * and is not ended for the lock. An install of a minute was, three times in a row,
 * and that parked the ticket. A slice-session.sh from before the record says
 * nothing here (slice-start.ts).
 */
const isStartingUp = (n: TicketId): boolean =>
  hasSession(n) && lastStart(worktreeFor(n))?.state === "starting";
/** `isWaitingOnLock`, for what is said and done about the wait itself. */
const waitsOnLock = (n: TicketId): boolean =>
  isWaitingOnLock(n) && !isStartingUp(n);
const lockEnabled = config.exclusiveLockPaths.length > 0;

/**
 * A slice refused the lock is told to end its turn, and an agent in a REPL
 * cannot do more than that: its process stays, so `.slice-live` names a live
 * session, `occupied` is true, and `runnable` never relaunches it. On
 * consumer-a one waited twelve hours on a lock that had been free since the
 * evening. So, with the lock free, a session that waits on it and whose
 * worktree has not changed for `LOCK_WAIT_QUIET` rounds is ended under
 * --auto, and started again by the ordinary relaunch; without --auto a
 * person reads that tab, and is told once.
 *
 * Per ticket: what its HEAD and `git status` were, and for how many rounds in
 * a row. Quiet, because an agent still committing its part that needed no
 * lock must not be cut off.
 */
const LOCK_WAIT_QUIET = 2;
type Seen = Map<TicketId, { state: string; rounds: number }>;
const lockWaitSeen: Seen = new Map();
/**
 * The same while the lock is held, for `idleOnLock`. Not one map for both: a
 * session is ended two quiet rounds after the lock frees, however long it was
 * quiet before.
 */
const lockHeldSeen: Seen = new Map();
/** What `idleOnLock` answered last, for `goingOn`. */
let lockIdle: ReadonlySet<TicketId> = new Set();
/** Ended by `wakeLockWaiters` since their last launch: no failed start (`noteStarts`). */
const endedForLock = new Set<TicketId>();
/** Told once per ticket that the lock it waits on is free, and its session stays. */
const lockWaitTold = new Set<TicketId>();

/**
 * For how many rounds in a row this slice's HEAD and `git status` have not
 * changed, this one included. Asked once a round per map.
 */
function quietRounds(seen: Seen, n: TicketId): number {
  const wt = worktreeFor(n);
  const state = [
    run(["git", "rev-parse", "HEAD"], { cwd: wt, allowFail: true }).out,
    run(["git", "status", "--porcelain"], { cwd: wt, allowFail: true }).out,
  ].join("\n");
  const before = seen.get(n);
  const rounds = before?.state === state ? before.rounds + 1 : 0;
  seen.set(n, { state, rounds });
  return rounds;
}

/**
 * The slices whose session has nothing to do until the DB lock frees: refused
 * at the claim, the lock still held, and quiet for `LOCK_WAIT_QUIET` rounds.
 * They take no slot, with --auto and without. Called each round with that
 * round's reading of the holder; with the lock free there are none.
 *
 * A session that waits stays open (`wakeLockWaiters`), and only the lock's
 * release ends the wait. Counted in a slot, it could wait for ever: the holder,
 * sent back after a failed land, found the only slot taken by a slice that
 * waited for that land. Before it is quiet it may still be committing the part
 * that needs no lock, and one that starts to work again counts again.
 *
 * What ends a run asks it too (`goingOn`): such a session goes on only when the
 * lock's holder does.
 */
function idleOnLock(tickets: Ticket[], holder: string): Set<TicketId> {
  const waiting =
    holder === ""
      ? []
      : tickets.filter((t) => t.open && waitsOnLock(t.id) && hasSession(t.id));
  const ids = new Set(waiting.map((t) => t.id));
  for (const id of lockHeldSeen.keys()) {
    if (!ids.has(id)) lockHeldSeen.delete(id);
  }
  return new Set(
    waiting
      .filter((t) => quietRounds(lockHeldSeen, t.id) >= LOCK_WAIT_QUIET)
      .map((t) => t.id),
  );
}

/**
 * The agent under a session, ended the way `slice-land.sh`'s
 * `end_agent_under` ends it: TERM to the session shell's children, KILL after
 * five seconds, never the shell itself, whose trap clears `.slice-live` and
 * which closes its tab with exit 86 under --self-land.
 */
function endAgentUnder(pid: number): boolean {
  const kids = () => run(["pgrep", "-P", String(pid)], { allowFail: true }).ok;
  const wait = (ms: number) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  run(["pkill", "-TERM", "-P", String(pid)], { allowFail: true });
  // Not asked again once the answer was no: what the shell itself runs on its way
  // out (`git`, `rm`) would be taken for an agent that is still there, and killed.
  let left = kids();
  for (let waited = 0; left && waited < 10; waited += 1) {
    wait(500);
    left = kids();
  }
  if (left) {
    run(["pkill", "-KILL", "-P", String(pid)], { allowFail: true });
    wait(500);
    left = kids();
  }
  return !left;
}

/**
 * Sessions waiting on a lock that is free now: ended once quiet under
 * --auto, named once otherwise. Called each round with that round's reading
 * of the holder.
 *
 * Not a held one: `azelf hold` says its session carries on, and nothing would
 * start the slice again under the hold. Its rounds of quiet count from the
 * release. The hold is asked of git again before a session is ended, since a
 * land may have taken half an hour after the top of the round.
 *
 * Nor one a person answered after it handed its slice over: the answer would go
 * with it (`answeredAfterHandOver`). It is named once, as without --auto, and
 * neither line offers to end it.
 */
function wakeLockWaiters(tickets: Ticket[], holder: string): void {
  if (!lockEnabled) return;
  const waiting =
    holder === ""
      ? tickets.filter(
          (t) =>
            t.open && !holds.has(t.id) && waitsOnLock(t.id) && hasSession(t.id),
        )
      : [];
  const ids = new Set(waiting.map((t) => t.id));
  for (const id of lockWaitSeen.keys()) {
    if (!ids.has(id)) lockWaitSeen.delete(id);
  }
  for (const id of lockWaitTold) {
    if (!ids.has(id)) lockWaitTold.delete(id);
  }
  for (const t of waiting) {
    if (lockWaitTold.has(t.id)) continue;
    const tell = (rest: string) => {
      lockWaitTold.add(t.id);
      console.log(
        `  ${ref(
          t.id,
        )} waits on the DB lock, which is free now — tell its session to go on${rest}`,
      );
    };
    const answered =
      ": it was answered after it handed its slice over, and a new one would not know the answer";
    if (!autoLand) {
      const pid = liveSession(t.id);
      tell(
        pid !== null && answeredAfterHandOver(t.id, pid)
          ? answered
          : ", or end it and it is started again",
      );
      continue;
    }
    const wt = worktreeFor(t.id);
    const rounds = quietRounds(lockWaitSeen, t.id);
    if (rounds < LOCK_WAIT_QUIET || holdOf(repoRoot, wt)) continue;
    const pid = liveSession(t.id);
    // Asked again: ending the session before this one took seconds, and a person
    // can have started this slice again in them.
    if (pid === null || isStartingUp(t.id)) continue;
    if (answeredAfterHandOver(t.id, pid)) {
      tell(answered);
      continue;
    }
    lockWaitSeen.delete(t.id);
    let since = "";
    try {
      const at = statSync(join(wt, LOCK_WAIT_MARKER)).mtime;
      since = `, which has waited on it since ${String(at.getHours()).padStart(
        2,
        "0",
      )}:${String(at.getMinutes()).padStart(2, "0")}`;
    } catch {
      // Gone since it was read: the session claimed the lock after all.
    }
    console.log(
      `  ${ref(
        t.id,
      )}: the DB lock is free — ending its session${since}, to start it again`,
    );
    endedForLock.add(t.id);
    console.log(
      endAgentUnder(pid)
        ? "    ended the agent in that tab — the session exits and the tab closes."
        : `    could not end the agent under pid ${pid} — close that tab yourself.`,
    );
  }
}

/** When we launched a ticket, so a slow start isn't launched twice. */
const launchedAt = new Map<TicketId, number>();
/** The launched ones whose command was only printed, for a person to paste. */
const toPaste = new Set<TicketId>();
/** How many starts in a row ended without a session, a failed prep included. */
const failedStarts = new Map<TicketId, number>();
/** With this many the slice is parked: `noteStarts` and `prepFailed`. */
const MAX_FAILED_STARTS = 3;

// The grace window is the LAUNCHER'S, not a constant here: under Warp it has
// to cover a URI dispatch, a full shell startup and the hook; under tmux the
// command starts at once; under manual a human has to paste. The "never came
// up" report (`noteStarts`) reads the same number, so it is a diagnostic
// threshold as much as a timeout — which is why the launcher declares it rather
// than every launcher sharing whichever value Warp needed.
//
// Past the window, a slice-session.sh for the ticket that is still running
// keeps it occupied: the window is wall-clock time, and a Mac that sleeps
// right after a start lets it run out (`startingSession`).
//
// Neither counts for a slice that is marked done. Its agent often stays at its
// prompt, and slice-done.sh has cleared `.slice-live`, so its slice-session.sh
// looks like one that has not claimed the slice yet. Counted as that, a slice
// whose land parked kept its slot, and the run neither started the next ticket
// nor ended.
function occupied(n: TicketId): boolean {
  if (hasSession(n)) return true;
  if (isReadyToLand(n)) return false;
  const t = launchedAt.get(n);
  if (t !== undefined && Date.now() - t < launcher.startingGraceMs) return true;
  return startingSession(n);
}

/**
 * What a session said when its turn ended (slice-finished.sh): the head it
 * said it at, finished or stuck, and its report. Null without the marker, or
 * with one that does not parse.
 */
type Finished = { head: string; kind: "finished" | "stuck"; report: string };
function finishedSaid(n: TicketId): Finished | null {
  let text: string;
  try {
    text = readFileSync(join(worktreeFor(n), FINISHED_MARKER), "utf8");
  } catch {
    return null;
  }
  const [head = "", kind = "", ...rest] = text.split("\n");
  if (!/^[0-9a-f]{40}$/.test(head.trim())) return null;
  const k = kind.trim();
  if (k !== "finished" && k !== "stuck") return null;
  return { head: head.trim(), kind: k, report: rest.join("\n").trim() };
}

/**
 * A live session whose turn is over, at the branch's current head: waiting
 * for a person, not running.
 *
 * Without --auto a session finishes, says so in its tab and sits at its
 * prompt. Its shell is alive, so `occupied` is true, and on consumer-b the
 * run said "3 running" for hours over three sessions that had been done
 * inside ten minutes; the person read commit times and the quiet of the
 * worktrees instead, and copied each report out of its tab. The marker is
 * what a session says instead, report included.
 *
 * A marker behind the branch is stale — the session went on — and the slice
 * is running again. A slice marked done is to land, whatever it said before.
 */
function waitingForYou(n: TicketId): Finished | null {
  if (!occupied(n) || isReadyToLand(n)) return null;
  const said = finishedSaid(n);
  if (!said) return null;
  return said.head === branchHead(n) ? said : null;
}

/** Written for a session started before this run, when the run is --auto. */
const RUN_MODE_MARKER = ".slice-run-mode";

/** Was this session told to land itself? On its command line, or parked in flags. */
function selfLands(n: TicketId, pid: number): boolean {
  const cmd = run(["ps", "-ww", "-o", "command=", "-p", String(pid)], {
    allowFail: true,
  }).out;
  if (cmd.split(/\s+/).includes("--self-land")) return true;
  try {
    return readFileSync(join(worktreeFor(n), ".slice-flags"), "utf8")
      .split("\n")
      .includes("--self-land");
  } catch {
    return false;
  }
}

/**
 * What a run says to the sessions it found already open, in its first round.
 *
 * A session has the prompt of the run that started it. Under a restart with
 * --auto it still says "a human releases this slice", and on consumer-b's Backend
 * #196 another session told it that had changed; nothing in the worktree could
 * confirm that, so it asked, and a person who was away was asked with it.
 *
 * Evidence, and nothing acts on it. A session told nothing goes on as it was, and
 * a run does not land a session that said it finished: that session was told a
 * person releases it. Its own marker and not `.slice-flags`, which the next session
 * reads back to turn things on: a `--self-land` parked there would land one
 * started by hand later.
 */
function noteRunMode(tickets: Ticket[]): void {
  for (const t of tickets) {
    if (!t.open || !hasWorktree(t.id)) continue;
    const wt = worktreeFor(t.id);
    const path = join(wt, RUN_MODE_MARKER);
    if (!autoLand) {
      rmSync(path, { force: true });
      continue;
    }
    const pid = liveSession(t.id);
    if (pid === null || selfLands(t.id, pid)) continue;
    const told = ignoredIn(wt, RUN_MODE_MARKER);
    if (told) {
      writeFileSync(
        path,
        `auto\nWritten at ${new Date().toISOString()} by the dispatcher (pid ${
          process.pid
        }), which runs with --auto and found this session open. A slice in this mode lands when it says it is done: ./scripts/slice-done.sh, and not slice-finished.sh. A comment on the ticket that asks for a person's release still stands.\n`,
      );
    }
    console.log(
      `  ${ref(
        t.id,
      )}: its session (pid ${pid}) was started without --auto, so it still waits for a person — ./scripts/slice-done.sh in its tab releases it${
        told ? `; ${RUN_MODE_MARKER} tells it, if it asks` : ""
      }`,
    );
  }
}

/** What each slice's session last said, as `head:kind`, so it is said once. */
const saidFinished = new Map<TicketId, string>();

/** The first line of a report, for a one-line mention of it. */
const firstLine = (s: string): string => s.split("\n")[0]?.trim() ?? "";

/**
 * Say once, when it changes, that a session's turn is over and where its
 * report is — the line a person at the dispatcher, or a supervising session,
 * reads instead of the tab. Said again only for a new marker: a session told
 * to go on that finishes a second time has a new head.
 */
function noteFinished(all: Ticket[]): void {
  for (const t of all) {
    if (!t.open) continue;
    const said = waitingForYou(t.id);
    const key = said ? `${said.head}:${said.kind}` : "";
    if (key === (saidFinished.get(t.id) ?? "")) continue;
    saidFinished.set(t.id, key);
    if (!said) continue;
    const report = `${worktreeFor(t.id)}/${FINISHED_MARKER}`;
    if (said.kind === "stuck") {
      console.log(
        `\n[round ${round}] ${ref(t.id)} is stuck: ${firstLine(
          said.report,
        )}\n  its report: ${report} — a person takes it from here; its session is open in its tab`,
      );
    } else {
      console.log(
        `\n[round ${round}] ${ref(t.id)} finished its turn at ${said.head.slice(
          0,
          7,
        )} — report in ${report}\n  read it, then ./scripts/slice-done.sh there lands it, or tell the session to go on`,
      );
    }
  }
}

/**
 * Where Claude Code keeps the transcripts of sessions started in `wt`: one
 * directory per working directory, named by the path with every character
 * that is not a letter or digit made a `-`. Tried as given and as its real
 * path, since the session may have been started through either. Null when
 * neither exists — another agent, or a session that has written nothing yet.
 */
function transcriptDir(wt: string): string | null {
  const root = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  let real = wt;
  try {
    real = realpathSync(wt);
  } catch {
    // The worktree is gone; the path as given is all there is.
  }
  for (const p of new Set([wt, real])) {
    const dir = join(root, "projects", p.replace(/[^a-zA-Z0-9]/g, "-"));
    if (existsSync(dir)) return dir;
  }
  return null;
}

/**
 * The newest sign that a slice's session is working, in ms since the epoch:
 * a changed or untracked file in its worktree, its head commit, the start of
 * the session (`.slice-live`), a write to its agent transcript. Null when the
 * worktree cannot be read.
 *
 * WHY THESE
 * ---------
 * `occupied()` is "its shell is alive", and a session at its prompt keeps its
 * shell alive whether it finished, stopped on an API error, or waits for an
 * answer. On consumer-b one died when the Mac slept, with 30 files
 * uncommitted, and the run said "1 running" for an hour and a half; the
 * person noticed because nothing in the worktree changed any more. Files and
 * commits are what every agent leaves. The transcript is what moves while a
 * session reads and thinks without writing a file; only Claude Code's is
 * found, and without one the rest still stands.
 */
function lastActivity(n: TicketId): number | null {
  const wt = worktreeFor(n);
  const changed = run(["git", "diff", "--name-only", "-z", "HEAD"], {
    cwd: wt,
    allowFail: true,
  });
  if (!changed.ok) return null;
  const untracked = run(
    ["git", "ls-files", "--others", "--exclude-standard", "-z"],
    { cwd: wt, allowFail: true },
  );
  let latest = 0;
  const seen = (path: string) => {
    try {
      latest = Math.max(latest, statSync(path).mtimeMs);
    } catch {
      // Deleted, or gone between the listing and the stat.
    }
  };
  for (const f of `${changed.out}\0${untracked.out}`.split("\0")) {
    if (f) seen(join(wt, f));
  }
  const head = run(["git", "log", "-1", "--format=%ct"], {
    cwd: wt,
    allowFail: true,
  });
  if (head.ok) latest = Math.max(latest, Number(head.out) * 1000 || 0);
  seen(join(wt, LIVE_MARKER));
  const transcripts = transcriptDir(wt);
  if (transcripts) {
    for (const f of readdirSync(transcripts)) {
      if (f.endsWith(".jsonl")) seen(join(transcripts, f));
    }
  }
  return latest;
}

/**
 * Running sessions with no sign of work for `quietAfterMinutes`, by when the
 * last sign was. Rebuilt every round by `noteQuiet`; the round line and the
 * ending read it.
 */
const quietSince = new Map<TicketId, number>();
/** The stretch of quiet already said, per slice, by its last sign of work. */
const saidQuiet = new Map<TicketId, number>();

/** `14:05`, in this machine's time, for a line a person reads at the time. */
const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 5);
/** `47 min`, or `38 s` under a minute and a half: how long a sleep was. */
const aboutLong = (ms: number): string =>
  ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;
/** `2026-11-22 21:40`, local time: for a line read later, in a file. */
const stamp = (ms: number): string => {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(
    d.getDate(),
  )} ${clock(ms)}`;
};

/**
 * Live, and nobody else's: not done, not said to be over, not held, and not
 * waiting on the DB lock. Each of those is counted, and said, elsewhere.
 */
const shouldBeWorking = (t: Ticket): boolean =>
  t.open &&
  !holds.has(t.id) &&
  hasSession(t.id) &&
  !isReadyToLand(t.id) &&
  waitingForYou(t.id) === null &&
  !waitsOnLock(t.id);

/**
 * The API error a slice's session stopped on, with the transcript it is in, or
 * null. Only the newest transcript of the worktree counts, and only an error
 * newer than `.slice-live`: until a new session writes its first line, the newest
 * transcript is still the one of the session it replaced.
 */
function stoppedOnApiError(
  n: TicketId,
): (ApiError & { transcript: string }) | null {
  const wt = worktreeFor(n);
  const dir = transcriptDir(wt);
  if (!dir) return null;
  let newest: { path: string; at: number } | null = null;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".jsonl")) continue;
    const path = join(dir, f);
    const at = mtimeOf(path);
    if (at !== null && at > (newest?.at ?? 0)) newest = { path, at };
  }
  const error = newest && endedOnApiError(newest.path);
  const started = mtimeOf(join(wt, LIVE_MARKER));
  if (!newest || !error || started === null || error.at < started) return null;
  return { ...error, transcript: newest.path };
}

/** The last write of a subagent of this session, or 0. It wakes the session. */
function lastSubagentWrite(transcript: string): number {
  const dir = join(transcript.slice(0, -".jsonl".length), "subagents");
  try {
    return Math.max(
      0,
      ...readdirSync(dir, { recursive: true, encoding: "utf8" }).map(
        (f) => mtimeOf(join(dir, f)) ?? 0,
      ),
    );
  } catch {
    return 0;
  }
}

/**
 * Did someone speak to this session after it handed its slice over
 * (`slice-done.sh --hand-over`)? What they said is in its conversation and
 * nowhere else: a new session knows the ticket, and would ask again or decide by
 * itself.
 *
 * The hand-over leaves the session's pid in `.slice-interrupted`, and only the
 * next session removes it, so the same pid there is this session's hand-over. The
 * file is as old as the first one: slice-done.sh does not write it again for a
 * second. Every transcript counts and not only the newest, because `/clear` and
 * `--resume` start another.
 */
function answeredAfterHandOver(n: TicketId, pid: number): boolean {
  const wt = worktreeFor(n);
  const marker = join(wt, INTERRUPTED_MARKER);
  const at = mtimeOf(marker);
  const dir = transcriptDir(wt);
  if (at === null || !dir) return false;
  if (readFileSync(marker, "utf8").split("\n")[0]?.trim() !== String(pid)) {
    return false;
  }
  return readdirSync(dir).some(
    (f) => f.endsWith(".jsonl") && toldSince(join(dir, f), at),
  );
}

/**
 * How long a session cut off by an API error is left alone first. Claude Code
 * goes on by itself after some of them, within seconds where it was seen, and a
 * background task that ends wakes it too.
 */
const CUT_OFF_WAIT_MS = 5 * 60_000;
/** Times a slice is started again after an API error, per run. */
const CUT_OFF_RESTARTS = 3;
const cutOffRestarts = new Map<TicketId, number>();
/**
 * When this run last came back from a sleep, which gave no session any time, and
 * the tracker none to answer in. Never earlier than the wake, and later by as
 * long as it took to look (`lookForSleep`).
 */
let wokeAt = 0;

/**
 * A wait between rounds this much longer than `--interval` by the wall clock
 * was a sleep: the Mac's, or this process stopped. Seconds, like
 * SLICE_HEARTBEAT_SECONDS, so a test can make it small.
 */
const sleepGapMs = Number(process.env.SLICE_SLEEP_GAP_SECONDS ?? 60) * 1000;

/** What the wall clock is ahead by, over the clock that stands still in sleep. */
const wallAhead = (): number => Date.now() - performance.now();
let lastAhead = wallAhead();

/**
 * Notice a sleep since the last look, wherever it fell. `noteSleep` sees one in
 * the wait between two rounds and no other: a land takes as long as its gates
 * and its review do, and nothing here runs in the meantime that could look at a
 * clock. `performance.now()` stands still while the Mac sleeps (measured, see
 * REVIEW_TIMEOUT_MS), so the wall clock has moved ahead of it by the sleep. A
 * process that was only stopped is not seen here. A wall clock set ahead is
 * taken for a sleep, and costs some minutes of patience.
 */
function lookForSleep(): void {
  const ahead = wallAhead();
  if (ahead - lastAhead >= sleepGapMs) wokeAt = Date.now();
  lastAhead = ahead;
}

/**
 * How long it is since `since`, for a limit that a sleep starts again: from the
 * wake, when there was one after it. It looks for the sleep itself, because the
 * caller may have come from something long that nothing looked during.
 */
function awakeSince(since: number): number {
  lookForSleep();
  return Date.now() - Math.max(since, wokeAt);
}

/**
 * Is this slice to be started again because an API error cut its session off?
 * The session to end and the error, or null.
 *
 * Every condition is one under which ending it would cost more than it brings:
 *  - the ordinary relaunch would not take the slice (`mayStart`), and it would
 *    be left with no session at all; the same for a rebase in progress in it,
 *    which would then read as someone's work by hand;
 *  - the session was started without --auto, so a person may be at its tab, and
 *    the one that replaced it would land by itself;
 *  - no read of the tracker went through this round, so the network is gone, and
 *    a new session would stop on the same error;
 *  - a person answered it after it handed its slice over, and the answer would
 *    go with it (`answeredAfterHandOver`).
 * The hold is asked of git again, since a land may have taken half an hour after
 * the top of the round.
 */
function cutOffToRestart(
  t: Ticket,
  tickets: Ticket[],
): { pid: number; error: ApiError } | null {
  if (!autoLand || once || outageSince !== null) return null;
  if ((cutOffRestarts.get(t.id) ?? 0) >= CUT_OFF_RESTARTS) return null;
  if (!shouldBeWorking(t) || !mayStart(t, tickets, false)) return null;
  if (t.exclusive && exclusiveInFlight(tickets)?.id !== t.id) return null;
  const error = stoppedOnApiError(t.id);
  if (!error?.passing) return null;
  const at = lastActivity(t.id);
  if (at === null) return null;
  const last = Math.max(at, error.at, lastSubagentWrite(error.transcript));
  if (awakeSince(last) < CUT_OFF_WAIT_MS) return null;
  const wt = worktreeFor(t.id);
  if (holdOf(repoRoot, wt) || handWork(wt)) return null;
  const pid = liveSession(t.id);
  if (pid === null || !selfLands(t.id, pid)) return null;
  return answeredAfterHandOver(t.id, pid) ? null : { pid, error };
}

/**
 * End the sessions an API error cut off, so this round or the next starts their
 * slices again. On consumer-a one slice lost its turn four times in a day because
 * the Mac slept during a response. The session then sits at its prompt, live, and
 * each time a person had to tell it to go on.
 *
 * As `azelf relaunch` does it: `.slice-interrupted` first, which keeps the
 * commits from landing as a finished ticket and closes the old tab, then the
 * agent. `.slice-live` is left to the old session's own trap: if the agent
 * cannot be ended, the slice still has a session and must not get a second.
 * Nothing in the worktree is touched, a finding in `.slice-reviews/` included.
 */
function restartCutOff(tickets: Ticket[]): void {
  for (const t of tickets) {
    const cut = cutOffToRestart(t, tickets);
    if (!cut) continue;
    const nth = (cutOffRestarts.get(t.id) ?? 0) + 1;
    cutOffRestarts.set(t.id, nth);
    console.log(
      `\n[round ${round}] ${ref(
        t.id,
      )}: an API error cut its session off at ${clock(
        cut.error.at,
      )} — ending it, to start the slice again (${nth} of ${CUT_OFF_RESTARTS} in this run); its commits and uncommitted files stay\n  it said: ${
        cut.error.text
      }`,
    );
    const marker = join(worktreeFor(t.id), INTERRUPTED_MARKER);
    const before = existsSync(marker) ? readFileSync(marker, "utf8") : null;
    writeFileSync(marker, `${RELAUNCH_MARK}\n`);
    if (endAgentUnder(cut.pid)) {
      quietSince.delete(t.id);
      // Asked again below: the session that was live a moment ago is not.
      sessionAnswers.clear();
      startingAnswers.clear();
      processTable = null;
    } else {
      // A hand-over's own mark goes back: the session lives, and may be answered.
      if (before === null) rmSync(marker, { force: true });
      else writeFileSync(marker, before);
      console.log(
        `  could not end the agent under pid ${cut.pid} — close that tab yourself.`,
      );
    }
  }
}

/** The errors already reported by `noteApiErrors`, per slice, by their time. */
const saidApiError = new Map<TicketId, number>();

/**
 * Say at once, and once, that a session stopped on an error a new session would
 * run into as well: signed out, a usage limit reached. Nothing here can put that
 * right, so there is nothing to wait for.
 */
function noteApiErrors(all: Ticket[]): void {
  for (const t of all) {
    if (!shouldBeWorking(t)) continue;
    const error = stoppedOnApiError(t.id);
    if (!error || error.passing || saidApiError.get(t.id) === error.at) {
      continue;
    }
    saidApiError.set(t.id, error.at);
    console.log(
      `\n[round ${round}] ${ref(t.id)}: its session stopped at ${clock(
        error.at,
      )} on an error a new session would run into as well: ${
        error.text
      }\n  it is not started again: put that right, then tell it in its tab to go on`,
    );
  }
}

/**
 * Say once per stretch of quiet that a running session has shown no sign of
 * work, and count it apart from running. Not "stalled": a session thinking
 * for 31 minutes is quiet too, so the line says where to look and azelf types
 * nothing into the tab. A slice waiting on the DB lock, one that said its
 * turn is over, and one marked done are each counted elsewhere already. When its
 * transcript ends on an API error the line names it, and one that is about to be
 * started again for that (`restartCutOff`) is not called quiet.
 *
 * Nor a held one: its session waits on a person, and "may have stopped" sent
 * that person on consumer-b to look for the question in the worktree.
 * `noteHolds` reminds of it instead. What was said before the hold is
 * forgotten, so a session still quiet after the release is said again.
 */
function noteQuiet(all: Ticket[]): void {
  quietSince.clear();
  if (quietAfterMinutes <= 0) return;
  const now = Date.now();
  for (const t of all) {
    if (holds.has(t.id)) {
      saidQuiet.delete(t.id);
      continue;
    }
    if (!shouldBeWorking(t)) continue;
    const at = lastActivity(t.id);
    if (at === null || now - at < quietAfterMinutes * 60_000) continue;
    if (cutOffToRestart(t, all)) continue;
    quietSince.set(t.id, at);
    if (saidQuiet.get(t.id) === at) continue;
    saidQuiet.set(t.id, at);
    const transcript = transcriptDir(worktreeFor(t.id))
      ? ", nothing in its transcript"
      : "";
    const error = stoppedOnApiError(t.id);
    const restarts = cutOffRestarts.get(t.id) ?? 0;
    const why = error
      ? `its session stopped at ${clock(error.at)} on an API error${
          restarts
            ? `, after ${restarts} restart${
                restarts === 1 ? "" : "s"
              } for one in this run`
            : ""
        }: ${error.text}\n  look at its tab: it goes on when it is told to`
      : "its session may have stopped (the Mac slept, an API error), be waiting at its prompt, or still be thinking: look at its tab";
    console.log(
      `\n[round ${round}] ${ref(t.id)} has been quiet for ${Math.round(
        (now - at) / 60_000,
      )} min — no changed file, no commit${transcript} since ${clock(
        at,
      )}\n  ${why}`,
    );
  }
}

/**
 * Prepped, open, but with nobody working in it — worth saying out loud.
 *
 * A slice that has declared itself done is excluded: it is unoccupied for the
 * best possible reason, and `noteStarts` says of this set "never came up …
 * it will be relaunched", which would be two false statements about a slice
 * that came up, did the work, and is waiting on a land.
 */
const idleWorktrees = (tickets: Ticket[]) =>
  tickets.filter(
    (t) =>
      t.open && hasWorktree(t.id) && !occupied(t.id) && !isReadyToLand(t.id),
  );

/**
 * Empty when free; otherwise the holder, as db-lock-check.sh describes it —
 * the claim's owner first, and only when nobody holds the claim whatever the
 * scan turns up. Empty at once when the lock is not configured, so a project
 * without one pays no bash spawn per round for it.
 */
function dbLockHolder(): string {
  if (!lockEnabled) return "";
  const { out } = run(
    [
      "bash",
      "-c",
      'source scripts/db-lock-check.sh; db_lock_holder "" || true',
    ],
    { allowFail: true },
  );
  return out.trim();
}

/**
 * The open tickets of the run that hold the DB lock now: by the claim, or by what
 * the scan found. Every line that names a holder has `(<branch>, ` in it
 * (db-lock-check.sh).
 */
function lockHoldersIn(tickets: Ticket[]): Ticket[] {
  const said = dbLockHolder().split("\n");
  return tickets.filter(
    (t) => t.open && said.some((l) => l.includes(` (${branchFor(t.id)}, `)),
  );
}

/** `DB lock: free` / `held by ticket/44 since …` — one line, for the banner. */
function dbLockStatusLine(): string {
  const { out } = run(
    ["bash", "-c", "source scripts/db-lock-check.sh; db_lock_status_line"],
    { allowFail: true },
  );
  return out.trim();
}

/**
 * Every ticket's state and ready label, read again at the top of a round, in
 * the one call per ticket the state takes anyway. Each read on its own: one
 * that fails leaves that ticket as it was, and is returned rather than thrown.
 * The adapter throws on any failed `gh` call, and is right to at
 * plan time, where nothing has started yet. Here it ended runs: one `EOF` from
 * GitHub, seconds before it answered normally again, and the live sessions
 * were left with nothing to land them. A state read a round late is safe: a
 * ticket that is really closed waits one more round.
 *
 * Not the tickets this run landed. Their state is ours: a close that failed
 * after the land would read them open again, and `runnable` would prep a
 * fresh worktree for work that is already on the base branch. Their close is
 * retried instead, in `retryCloses`.
 *
 * And each blocker outside the set, once however many tickets it holds, so a
 * ticket starts the round after a person, or another dispatcher, closes what
 * held it. Read once at plan time, as it used to be, it held them for the
 * whole run. One that cannot be read keeps holding.
 */
function refreshOpenState(tickets: Ticket[]): {
  failed: { id: TicketId; error: string }[];
  allFailed: boolean;
} {
  const failed: { id: TicketId; error: string }[] = [];
  let read = 0;
  for (const t of tickets) {
    // Set at every land, where landedHeads is only when the head read back.
    if (landedFiles.has(t.id)) continue;
    read += 1;
    try {
      readAgain(t);
    } catch (e) {
      failed.push({ id: t.id, error: errorLine(e) });
    }
  }
  const closed = new Set<TicketId>();
  const outside = new Set(
    tickets.flatMap((t) => (t.open ? t.foreignBlockers : [])),
  );
  for (const id of outside) {
    read += 1;
    try {
      if (tracker.get(id).state !== "open") closed.add(id);
    } catch (e) {
      failed.push({ id, error: errorLine(e) });
    }
  }
  for (const t of tickets) {
    t.foreignBlockers = t.foreignBlockers.filter((b) => !closed.has(b));
    t.foreignHuman = t.foreignHuman.filter((b) => !closed.has(b));
  }
  return { failed, allFailed: read > 0 && failed.length === read };
}

/** What can change about a ticket while the run is going. Throws as `get` does. */
function readAgain(t: Ticket): void {
  const meta = tracker.get(t.id);
  t.open = meta.state === "open";
  t.ready = meta.labels.includes(config.readyLabel);
  t.effort = effortOn(meta);
}

// ─── paused: a ticket whose ready label was taken off ─────────────────────

/**
 * Tickets that were planned with the ready label, have no worktree, and do not
 * carry the label now. Taking it off is how a person keeps a ticket back while
 * a run is going. The run used to find out from `slice-session.sh` refusing
 * the prep: on consumer-b that was the same error every round for five tickets,
 * each try in a slot the next ticket could have had.
 *
 * Not one named without the label (`unlabelled`), which runs because it was
 * named, nor a person's ticket, which waits on its person. One with a worktree
 * has started, and its work goes on whatever the label says.
 */
const paused = new Set<TicketId>();

/** Bring `paused` up to date, and say each change once. */
function notePaused(tickets: Ticket[]): void {
  for (const t of tickets) {
    const now =
      t.open &&
      !t.ready &&
      !t.human &&
      !unlabelled.includes(t.id) &&
      !parked.has(t.id) &&
      !hasWorktree(t.id);
    if (now === paused.has(t.id)) continue;
    if (now) {
      paused.add(t.id);
      console.log(
        `\n[round ${round}] ${ref(t.id)} is paused — no longer labelled ${
          config.readyLabel
        }, so it is not started until the label is back`,
      );
      continue;
    }
    paused.delete(t.id);
    // Closed while it was paused: it is not coming back.
    if (!t.open) continue;
    console.log(
      `\n[round ${round}] ${ref(t.id)} is in the run again — ${
        t.ready ? `labelled ${config.readyLabel}` : "it has a worktree now"
      }`,
    );
  }
}

// ─── startCheck: a project's own condition for a start ────────────────────

const startCheck: string[] = config.startCheck ?? [];
const START_CHECK_SCRIPT = fileURLToPath(
  new URL("./slice-start-check.ts", import.meta.url),
);

/**
 * The tickets `startCheck` did not let start when it was last asked, with what
 * it said. Like a `paused` one, such a ticket takes no slot, holds its dependents
 * and nothing else, and has no worktree. Unlike one, it starts by itself: it is
 * asked again every round in which it could start otherwise.
 */
const refused = new Map<TicketId, StartRefusal>();
/** Tickets said to have a text that could not be read for the check. */
const saidUnread = new Set<TicketId>();
/**
 * Tickets for which the check itself fails, by when it first did with no answer
 * since. A round that does not ask about one, because something else holds it,
 * ends its time too: the next failure is then the first of a new one.
 */
const failingSince = new Map<TicketId, number>();
/**
 * How long that may last before the run no longer waits for an answer. As long as
 * for a tracker that does not answer, for the same reason: a check that reads
 * something over the network fails when the network does. In seconds, so a test
 * can make it short.
 */
const startCheckOutageMs =
  Number(process.env.SLICE_START_CHECK_OUTAGE_SECONDS ?? 1800) * 1000;

/**
 * Is an answer still waited for from a check that fails? A sleep starts the time
 * again, as in `noteUnreadable`. Nothing is asked in one, and the first try after
 * the wake often finds no network yet.
 */
function awaitsStartCheck(): boolean {
  return [...failingSince.values()].some(
    (since) => awakeSince(since) < startCheckOutageMs,
  );
}

/**
 * Ask `startCheck` about these, in one blocking call. `unread` has the ones that
 * could not be asked because the tracker did not give their text, with the error.
 * Once it cannot be reached no more are read, because each call would wait for
 * its own timeout.
 */
function askStartCheck(ids: TicketId[]): {
  answers: Map<TicketId, StartAnswer>;
  unread: Map<TicketId, string>;
} {
  const unread = new Map<TicketId, string>();
  const asked: { id: TicketId; text: string }[] = [];
  let down = "";
  for (const id of ids) {
    if (down) {
      unread.set(id, down);
      continue;
    }
    try {
      asked.push({ id, text: ticketBrief(tracker, id) });
    } catch (e) {
      unread.set(id, errorLine(e));
      if (isTrackerUnavailable(e)) down = errorLine(e);
    }
  }
  if (asked.length === 0) return { answers: new Map(), unread };
  // Started in azelf's own directory, as slice-install-run.ts is.
  const helper = run([process.execPath, START_CHECK_SCRIPT], {
    cwd: ownRoot,
    allowFail: true,
    input: JSON.stringify({
      cwd: repoRoot,
      command: startCheck,
      timeoutMs: startCheckTimeoutMs,
      tickets: asked,
    }),
  });
  let answers: StartAnswer[];
  try {
    // One line, whatever bun said on stderr after it.
    answers = JSON.parse(helper.out.split("\n")[0] ?? "") as StartAnswer[];
  } catch {
    const how = `the process that asks it ended: ${
      helper.out.split("\n").pop() || "no output"
    }`;
    answers = asked.map(() => ({ kind: "failed", how, said: "" }));
  }
  return {
    answers: new Map(asked.map((t, i) => [t.id, answers[i] as StartAnswer])),
    unread,
  };
}

/**
 * Ask about these tickets, bring `refused` up to date, and say each change once.
 * Returns the ones that could not be asked: they do not start this round, and
 * they are not refused either, because a run with nothing but refused tickets
 * left ends, and a tracker that did not answer once is no reason to. Nor is a
 * check that failed once, which is refused, and is in `failingSince` for that.
 */
function noteStartCheck(ids: TicketId[]): TicketId[] {
  const { answers, unread } = askStartCheck(ids);
  // Stopped while it was asked: the check died of that, and said nothing.
  if (stoppedBy) return ids;
  for (const [id, error] of unread) {
    if (saidUnread.has(id)) continue;
    saidUnread.add(id);
    console.log(
      `\n[round ${round}] couldn't read ${ref(id)} from ${
        tracker.name
      } to ask startCheck about it — not started, asked again next round: ${error}`,
    );
  }
  for (const [id, answer] of answers) {
    saidUnread.delete(id);
    if (answer.kind !== "failed") failingSince.delete(id);
    else if (!failingSince.has(id)) failingSince.set(id, Date.now());
    const before = refused.get(id);
    if (answer.kind === "go") {
      if (!refused.delete(id)) continue;
      console.log(
        `\n[round ${round}] ${ref(
          id,
        )} is in the run again — startCheck lets it start`,
      );
      continue;
    }
    refused.set(id, answer);
    if (JSON.stringify(before) === JSON.stringify(answer)) continue;
    console.log(`\n[round ${round}] ${ref(id)} waits — ${refusalLine(answer)}`);
    for (const line of refusalRest(answer)) console.log(`    ${line}`);
  }
  return [...unread.keys()];
}

/**
 * Take out of `refused` what it no longer describes: a ticket that was closed,
 * paused (`notePaused` has said that), or given a worktree by hand.
 */
function dropRefused(tickets: Ticket[]): void {
  for (const t of tickets) {
    if (!refused.has(t.id)) continue;
    const started = hasWorktree(t.id);
    if (t.open && !started && !paused.has(t.id)) continue;
    refused.delete(t.id);
    if (t.open && started) {
      console.log(
        `\n[round ${round}] ${ref(
          t.id,
        )} is in the run again — it has a worktree now`,
      );
    }
  }
}

/**
 * Under `--plan`: ask about every open ticket without a worktree, blocked ones
 * too, and list the ones that would wait. Before a night's run a person can still
 * do something about them. Not a person's ticket, which no session is opened for.
 */
function planStartCheck(tickets: Ticket[]): void {
  const asked = tickets.filter((t) => t.open && !t.human && !hasWorktree(t.id));
  if (startCheck.length === 0 || asked.length === 0) return;
  const { answers, unread } = askStartCheck(asked.map((t) => t.id));
  const waits = [...answers].flatMap(([id, a]) =>
    a.kind === "go" ? [] : [{ id, a }],
  );
  console.log(
    `\n  startCheck: ${
      waits.length === 0
        ? `asked about ${answers.size}, none would wait`
        : `${waits.length} of ${answers.size} would wait:`
    }`,
  );
  for (const { id, a } of waits) {
    console.log(`    ${ref(id)}  ${refusalLine(a)}`);
    for (const line of refusalRest(a)) console.log(`        ${line}`);
  }
  for (const [id, error] of unread) {
    console.log(
      `    ${ref(id)}  not asked: couldn't read it from ${
        tracker.name
      } — ${error}`,
    );
  }
}

// ─── drain: finish what has started, start nothing new ────────────────────

/**
 * Did `azelf drain` ask this run to start nothing new, at the last look? "Started"
 * means it has a worktree, as for `paused`: a slice sent back after red gates or
 * a BLOCK, one that waits on the DB lock and one whose session crashed go on.
 *
 * On consumer-b the only way to slow a run down was to take the ready label off
 * every ticket that had not started, 28 of them once, and to put it back later.
 */
let draining = false;
/** Set when the run ended because of it, for the list and the command after the loop. */
let drained = false;

/**
 * Look for the request again, and say each change once. Asked at the top of a
 * round, before the slots are given out, before each new worktree and before the
 * run ends over it: a land can take half an hour, and one round can prep several.
 */
function noteDrain(tickets: Ticket[]): void {
  const now = drainAsked(commonDir(), claimOwner());
  if (now === draining) return;
  draining = now;
  if (!now) {
    console.log(
      `\n[round ${round}] no longer draining — tickets are started again`,
    );
    return;
  }
  const left = goingOn(tickets).map((t) => ref(t.id));
  console.log(
    `\n[round ${round}] draining — nothing new starts${
      left.length === 0
        ? ", and nothing that has started is left to finish"
        : left.length === 1
          ? `; ${left[0]} goes on, and the run ends when it is done`
          : `; ${left.join(", ")} go on, and the run ends when they are done`
    }`,
  );
}

/**
 * The open tickets that can still get somewhere in this run. The run ends when
 * there are none, and a drain says with it what it waits for. One with a session
 * can, whatever the session says, and so can one a person holds. A parked one can
 * when a retry is due.
 *
 * Any other can when it can land or be started, now or once a slice that goes on
 * itself has landed. Not when it waits, however deep, for a parked ticket, a person
 * or a ticket that is not started: that wait would have no end. While the run
 * drains that is so for every ticket without a worktree, and what waits for another
 * run or another repo is not waited for either.
 *
 * The DB lock is such a wait too, for the ones refused at its claim, also when the
 * session is still open (`idleOnLock`). A holder that is not in this run may let go
 * of it at any time.
 */
function goingOn(tickets: Ticket[]): Ticket[] {
  const flying = exclusiveInFlight(tickets);
  const onHuman = waitingOnHuman(tickets);
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const memo = new Map<TicketId, boolean>();
  let holders: Ticket[] | undefined;
  const lockStays = (t: Ticket): boolean => {
    if (!isWaitingOnLock(t.id)) return false;
    holders ??= lockHoldersIn(tickets);
    return holders.some((h) => !goes(h));
  };
  const look = (t: Ticket): boolean => {
    if (!t.open || (draining && !hasWorktree(t.id))) return false;
    const live = occupied(t.id);
    if (live && !(lockIdle.has(t.id) && lockStays(t))) return true;
    // Its release brings a ticket that waits on a person no further.
    if (handsOff(t.id)) return draining || !onHuman.has(t.id);
    if (live) return false;
    const p = parked.get(t.id);
    if (p) return retryDue(t.id, p) !== null;
    if (awaitingLand(t, () => false)) return true;
    // From here on it needs a session.
    if (startsGivenUp()) return false;
    if (onHuman.has(t.id) || paused.has(t.id) || refused.has(t.id)) {
      return false;
    }
    if (draining && (hasLandRecord(t.id) || t.foreignBlockers.length > 0)) {
      return false;
    }
    if (lockStays(t)) return false;
    // Its group's one slot is taken until that one has landed.
    if (t.exclusive && flying && flying.id !== t.id && !goes(flying)) {
      return false;
    }
    return t.blockedBy.every((b) => {
      const o = byId.get(b);
      return o !== undefined && (!o.open || goes(o));
    });
  };
  const goes = (t: Ticket): boolean => {
    let known = memo.get(t.id);
    if (known === undefined) {
      // Until it is known, so tickets that wait for each other do not go on.
      memo.set(t.id, false);
      known = look(t);
      memo.set(t.id, known);
    }
    return known;
  };
  return tickets.filter(goes);
}

/** The tickets that wait for this one, by what of it they wait for. */
function waitingBehind(
  t: Ticket,
  tickets: Ticket[],
): { blocked: Ticket[]; onSlot: Ticket[]; onLock: Ticket[] } {
  const others = tickets.filter((o) => o.open && o.id !== t.id);
  const blocked = others.filter((o) => blockersInRun(o, tickets).includes(t));
  const onLock = others.filter((o) => waitsOnLock(o.id));
  return {
    blocked,
    onSlot:
      exclusiveInFlight(tickets)?.id === t.id
        ? others.filter((o) => o.exclusive && !blocked.includes(o))
        : [],
    onLock:
      onLock.length > 0 && lockHoldersIn(tickets).includes(t) ? onLock : [],
  };
}

/** The same in words, each to follow the ticket: for the parked ones at the end. */
function heldUpBy(t: Ticket, tickets: Ticket[]): string[] {
  const { blocked, onSlot, onLock } = waitingBehind(t, tickets);
  const names = (list: Ticket[]) => list.map((o) => ref(o.id)).join(", ");
  const wait = (list: Ticket[]) => (list.length === 1 ? "waits" : "wait");
  return [
    ...(blocked.length ? [`blocks ${names(blocked)}`] : []),
    ...(onSlot.length
      ? [
          `has the [${config.exclusiveLockLabel}] slot, and ${names(
            onSlot,
          )} ${wait(onSlot)} for it`,
        ]
      : []),
    ...(onLock.length
      ? [`holds the DB lock, and ${names(onLock)} ${wait(onLock)} for it`]
      : []),
  ];
}

// ─── first: a ticket to the front of the run ──────────────────────────────

/** The ticket that had the `exclusiveLockLabel` slot last: see `exclusiveInFlight`. */
let labelHolder: TicketId | undefined;

/**
 * What `azelf first` moved, and what went up before it: a child that joins later
 * and that another repo waits for goes behind these (`moveWaitedFor`).
 */
const movedByHand = new Set<TicketId>();

/**
 * Read what `azelf first` asked for since the last look, and do it. Was there
 * anything? Looked for before a land is chosen, before the slots are given out
 * and before each new worktree, as a drain is, and once more wherever the command
 * that picks the run up again is printed (`resumeCommand`), so it has the order
 * someone asked for.
 *
 * On consumer-b one ticket held up 13 in another repo and waited three hours
 * behind five that nothing waited for. The order was fixed when the run started.
 */
function noteFirst(tickets: Ticket[]): boolean {
  const asked = takeFirsts(commonDir(), claimOwner());
  for (const ids of asked) moveFirst(ids, tickets);
  return asked.length > 0;
}

/**
 * Put `ids` at the front of the run's list, in the order given, each behind its
 * open blockers in the run, however deep: without them the move would do nothing
 * for a blocked ticket.
 *
 * Only the list changes. What starts next (`runnable`), what lands next
 * (`landOrder`), which labelled ticket is next and the resume command all go by
 * it, and what may start at all does not. So a ticket that cannot start yet is
 * moved too, and why it cannot is said.
 */
function moveFirst(ids: TicketId[], tickets: Ticket[]): void {
  const front = new Set<Ticket>();
  const explained = new Set<TicketId>(ids);
  for (const id of ids) {
    const t = tickets.find((o) => o.id === id);
    if (!t?.open) {
      console.log(
        `\n[round ${round}] ${ref(id)} is closed already — nothing to move`,
      );
      continue;
    }
    const blockers = blockersInRun(t, tickets);
    for (const o of [...blockers, t]) front.add(o);
    const but = whyHeldBack(t, tickets).map((why) => `it ${why}`);
    console.log(
      `\n[round ${round}] ${ref(t.id)} goes first${afterBlockers(blockers)}${
        but.length
          ? `, but ${but.join(", and ")}`
          : hasWorktree(t.id) && blockers.length === 0
            ? " — it has started already, so it lands before the others that are done"
            : ""
      }`,
    );
    for (const b of blockers) {
      if (explained.has(b.id)) continue;
      explained.add(b.id);
      const why = whyHeldBack(b, tickets);
      if (why.length) console.log(`  ${ref(b.id)} ${why.join(", and ")}`);
    }
  }
  for (const t of front) movedByHand.add(t.id);
  putInFront(front, tickets);
}

/** `front` first, in its order, and the rest of the run's list as it was. */
function putInFront(front: Set<Ticket>, tickets: Ticket[]): void {
  // Asked in the old order, so that the slot stays where it is.
  exclusiveInFlight(tickets);
  const rest = tickets.filter((t) => !front.has(t));
  tickets.splice(0, tickets.length, ...front, ...rest);
}

/** ", after #21, which blocks it", for a ticket that moves up behind these. */
const afterBlockers = (blockers: Ticket[]): string =>
  blockers.length
    ? `, after ${blockers.map((b) => ref(b.id)).join(", ")}, which ${
        blockers.length === 1 ? "blocks" : "block"
      } it`
    : "";

/** The open tickets of the run that `t` waits for, however deep, the deepest first. */
function blockersInRun(t: Ticket, tickets: Ticket[]): Ticket[] {
  const found = new Set<Ticket>();
  const look = (o: Ticket): void => {
    for (const b of tickets) {
      if (!b.open || found.has(b) || !o.blockedBy.includes(b.id)) continue;
      look(b);
      found.add(b);
    }
  };
  look(t);
  return [...found];
}

/**
 * What keeps `t` from starting or landing now, each to follow its name: the words
 * for what `mayStart` and the group in `runnable` go by, so a condition added
 * there belongs here too. Without its blockers in the run, which `moveFirst`
 * says itself.
 */
function whyHeldBack(t: Ticket, tickets: Ticket[]): string[] {
  const why: string[] = [];
  const p = parked.get(t.id);
  if (handsOff(t.id)) why.push("is in use by hand");
  if (p) why.push(`is parked — ${firstLine(p.reason)}`);
  if (t.human) why.push(`waits on a human — labelled ${config.humanLabel}`);
  if (paused.has(t.id)) {
    why.push(`is paused — no longer labelled ${config.readyLabel}`);
  }
  const no = refused.get(t.id);
  if (no) why.push(`waits — ${refusalLine(no)}`);
  if (draining && !hasWorktree(t.id)) {
    why.push("is not started while the run drains");
  }
  if (waitsOnLock(t.id) && dbLockHolder() !== "") {
    why.push("waits for the DB lock");
  }
  if (hasLandRecord(t.id)) why.push("is pushed, and its land is not finished");
  for (const b of t.foreignBlockers) {
    why.push(
      `waits for ${ref(b)} ${
        isTicketId(b) ? "outside this run" : "in another repo"
      }${t.foreignHuman.includes(b) ? ", which waits on a human" : ""}`,
    );
  }
  const flying = t.exclusive ? exclusiveInFlight(tickets) : undefined;
  if (flying && flying !== t && !t.blockedBy.includes(flying.id)) {
    why.push(
      `waits for ${ref(flying.id)} — [${
        config.exclusiveLockLabel
      }] tickets run one at a time`,
    );
  }
  return why;
}

// ─── first on its own: a ticket another repo waits for ────────────────────

/** The open tickets in other repos that wait for a ticket of the run, by its id. */
const waitedForBy = new Map<TicketId, TicketId[]>();

/**
 * Ask the tracker who waits for each of these, one call per open ticket. Asked
 * when the plan is read and for a child that joins, and not again after that.
 *
 * The run sees what its own tickets wait for, and not who waits for them. In the
 * three hours `noteFirst` tells of, that was known only to a person who looked.
 *
 * Only another repo's tickets count: this repo's own are in the plan, by wave.
 * A ticket whose answer failed keeps its place, so a tracker that cannot answer
 * changes nothing. Once it cannot be reached no more are asked, because each call
 * would wait for its own timeout.
 */
function askWhoWaits(asked: Ticket[]): void {
  if (!tracker.blocking) return;
  const open = asked.filter((t) => t.open);
  const unread: Ticket[] = [];
  let error = "";
  for (const [i, t] of open.entries()) {
    try {
      const waiting = tracker
        .blocking(t.id)
        .filter((w) => w.state === "open" && !isTicketId(w.id));
      if (waiting.length) {
        waitedForBy.set(
          t.id,
          waiting.map((w) => w.id),
        );
      }
    } catch (e) {
      error ||= errorLine(e);
      if (isTrackerUnavailable(e)) {
        unread.push(...open.slice(i));
        break;
      }
      unread.push(t);
    }
  }
  if (unread.length > 0) {
    console.log(
      `\n  ⚠ couldn't read from ${
        tracker.name
      } whether another repo waits for ${unread
        .map((t) => ref(t.id))
        .join(", ")} — ${
        unread.length === 1 ? "it keeps its" : "they keep their"
      } place in the order: ${error}`,
    );
  }
}

/** The open tickets of the run that another repo waits for, in the run's order. */
const waitedFor = (tickets: Ticket[]): Ticket[] =>
  tickets.filter((t) => t.open && waitedForBy.has(t.id));

/**
 * Put those at the front as `azelf first` does, each behind its open blockers in
 * the run, but behind what `azelf first` itself moved: someone asked for that.
 */
function moveWaitedFor(tickets: Ticket[]): void {
  const waited = waitedFor(tickets);
  if (waited.length === 0) return;
  const front = new Set<Ticket>();
  const byHand = tickets.filter((t) => movedByHand.has(t.id));
  for (const t of [...byHand, ...waited]) {
    // One can be both, and a blocker of it can have joined since it was moved.
    if (waited.includes(t)) {
      for (const b of blockersInRun(t, tickets)) front.add(b);
    }
    front.add(t);
  }
  putInFront(front, tickets);
}

/**
 * Say which of them go first and who waits: those in `news`, and those that a
 * ticket in `news` blocks. After `moveWaitedFor`, whose order it reads.
 */
function printWaitedFor(news: Ticket[], tickets: Ticket[]): void {
  const lines = waitedFor(tickets).flatMap((t) => {
    const blockers = blockersInRun(t, tickets);
    if (![t, ...blockers].some((o) => news.includes(o))) return [];
    const byHand = tickets
      .slice(0, tickets.indexOf(t))
      .filter((o) => o.open && movedByHand.has(o.id) && !blockers.includes(o));
    const by = waitedForBy.get(t.id) ?? [];
    return [
      `  ${ref(t.id)} goes ${
        byHand.length
          ? `right behind ${byHand
              .map((o) => ref(o.id))
              .join(", ")} (azelf first)`
          : "first"
      }${afterBlockers(blockers)} — ${by.map(ref).join(", ")} in another repo ${
        by.length === 1 ? "waits" : "wait"
      } for it`,
    ];
  });
  if (lines.length > 0) console.log(`\n${lines.join("\n")}`);
}

// ─── --parent: the children that join ─────────────────────────────────────

/** Ready tickets read and found not to be under the parent: not read again. */
const notUnder = new Set<TicketId>();
/** Children said once and left out of this run. */
const leftOut = new Set<TicketId>();

/**
 * Under `--parent`, at the top of each round after the first: the run's set is
 * read again. A ready ticket under the parent that the run does not have joins
 * it, the way the plan took its tickets — claimed, given its wave, one line. One
 * the run has that lost the ready label is paused, as in any run (`paused`).
 *
 * A bare run does not do this, on purpose: it would pull in every ticket
 * labelled after it started, which nobody planned for it. Here the parent is
 * the plan, so a child labelled later belongs to it.
 *
 * In the steady state this is one call, `listReady`. A new ready ticket costs
 * the parent's `children` and, for one the tracker does not list as a child, its
 * body. One that is not under the parent is remembered and not read again, so
 * a body that gains `## Parent` mid-run is missed until the next run. A child
 * held by another run, a parent itself, or with a blocker only its body names,
 * is said once and left out. A failed read is a look that found nothing.
 *
 * While the run drains no child joins to be started. It is asked at the end of the
 * drain alone, so that a child labelled meanwhile is in the list of what is left.
 */
function joinChildren(parent: TicketId): void {
  let ready: TicketId[];
  try {
    ready = tracker.listReady(config.readyLabel);
  } catch {
    return;
  }

  const known = new Set(tickets.map((t) => t.id));
  const fresh = ready.filter(
    (id) =>
      id !== parent && !known.has(id) && !notUnder.has(id) && !leftOut.has(id),
  );
  if (fresh.length === 0) return;
  const { body, get } = trackerReads();
  let under: TicketId[];
  try {
    const native = new Set(tracker.children?.(parent) ?? []);
    under = fresh.filter((id) => {
      if (native.has(id)) return true;
      if (parentFromBody(body(id), tracker) === parent) return true;
      notUnder.add(id);
      return false;
    });
  } catch {
    return;
  }
  if (under.length === 0) return;

  const leave = (id: TicketId, why: string) => {
    leftOut.add(id);
    console.log(
      `\n[round ${round}] ${ref(id)} is ready under ${ref(parent)}, but ${why}`,
    );
  };
  const inSet = new Set([...known, ...under]);
  const joined: Ticket[] = [];
  for (const id of under) {
    let built: ReturnType<typeof planTicket>;
    let kids: TicketId[];
    try {
      // A heading over work, like the epics a plan leaves out: a session on
      // it would be a session on everything under it.
      kids = [
        ...(tracker.children?.(id) ?? []),
        ...under.filter(
          (o) => o !== id && parentFromBody(body(o), tracker) === id,
        ),
      ].filter((k) => k !== id);
      built = planTicket(id, inSet, body, get);
    } catch {
      continue;
    }
    const { ticket, missing } = built;
    // The list can lag a label that was just taken off again.
    if (!ticket.open || !ticket.ready) continue;
    if (kids.length) {
      leave(
        id,
        `it is a parent itself (of ${[...new Set(kids)]
          .map(ref)
          .join(", ")}) — left out of this run; its children are the work`,
      );
      continue;
    }
    if (missing && !ignoreBodyBlockers) {
      leave(
        id,
        `its body names ${missing.blockers
          .map(ref)
          .join(", ")} as blocking it and ${
          tracker.name
        } has no such edge — left out of this run. ${launcherCommand()} run --sync-edges writes the edge; --ignore-body-blockers runs it anyway`,
      );
      continue;
    }
    const a = tryTake(runLock(id), claimOwner());
    if (!a.taken) {
      leave(id, `${heldLine(a.holder, [id])} — left out of this run`);
      continue;
    }
    claimed.push(id);
    joined.push(ticket);
  }
  if (joined.length === 0) return;

  // A blocker that was outside the set is in it now, and its wave says so. A
  // cycle through a joiner is the tracker's to fix: the joiners leave again and
  // the run goes on with what it had.
  const ids = new Set(joined.map((t) => t.id));
  const before = tickets.map((t) => ({
    t,
    blockedBy: t.blockedBy,
    foreignBlockers: t.foreignBlockers,
    foreignHuman: t.foreignHuman,
  }));
  for (const t of tickets) {
    const moving = t.foreignBlockers.filter((b) => ids.has(b));
    if (moving.length === 0) continue;
    t.blockedBy = [...t.blockedBy, ...moving];
    t.foreignBlockers = t.foreignBlockers.filter((b) => !ids.has(b));
    t.foreignHuman = t.foreignHuman.filter((b) => !ids.has(b));
  }
  try {
    assignWaves([...tickets, ...joined]);
  } catch (e) {
    for (const { t, ...was } of before) Object.assign(t, was);
    assignWaves(tickets);
    for (const t of joined) {
      release(runLock(t.id), process.pid);
      claimed.splice(claimed.indexOf(t.id), 1);
      leave(t.id, `${(e as Error).message} — left out of this run`);
    }
    return;
  }
  tickets.push(...joined);
  const cap = maxParallel;
  if (value("--max") === undefined) {
    maxParallel = Math.max(maxParallel, widestWave(tickets));
  }
  for (const t of joined) {
    console.log(
      draining
        ? `\n[round ${round}] ${ref(t.id)} is ready under ${ref(
            parent,
          )} since the run started — not started, because the run drains`
        : `\n[round ${round}] ${ref(t.id)} joined — ready under ${ref(
            parent,
          )} since the run started (wave ${t.wave + 1})`,
    );
  }
  if (draining) return;
  askWhoWaits(joined);
  moveWaitedFor(tickets);
  printWaitedFor(joined, tickets);
  if (maxParallel > cap) {
    console.log(
      `  concurrency cap: ${cap} → ${maxParallel}, the widest wave now`,
    );
  }
}

// How long every read may fail before the run gives up: long enough to ride
// out a VPN reconnecting, short enough that a run whose network is gone for
// good says so the same morning. Seconds, like SLICE_HEARTBEAT_SECONDS, so a
// test can wait two of them instead of thirty minutes.
const trackerOutageMs =
  Number(process.env.SLICE_TRACKER_OUTAGE_SECONDS ?? 1800) * 1000;

/** `30 minutes`, `2 seconds`. */
function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} second${s === 1 ? "" : "s"}`;
  return `${Math.round(s / 60)} minutes`;
}

// The streak of rounds with a failed read: which tickets, how many rounds,
// when it was last said, and since when every read has failed.
const unreadable = new Set<TicketId>();
let unreadableRounds = 0;
let unreadableSaidAt = 0;
let outageSince: number | null = null;

/**
 * What a round's failed reads print: the first round of a streak, the
 * heartbeat while it lasts, and the round it ends. Returns why the run must
 * stop, once every read has failed for `trackerOutageMs`. A sleep starts that
 * time again: the Mac was not asking, and right after the wake its own network
 * is often not back yet.
 */
function noteUnreadable(
  failed: { id: TicketId; error: string }[],
  allFailed: boolean,
): string | null {
  outageSince = allFailed ? outageSince ?? Date.now() : null;
  if (failed.length === 0) {
    if (unreadableRounds > 0) {
      console.log(
        `\n[round ${round}] ${tracker.name} answers again (${[...unreadable]
          .map(ref)
          .join(", ")} unreadable for ${unreadableRounds} round${
          unreadableRounds === 1 ? "" : "s"
        })`,
      );
    }
    unreadable.clear();
    unreadableRounds = 0;
    return null;
  }
  for (const f of failed) unreadable.add(f.id);
  unreadableRounds += 1;
  const ids = failed.map((f) => ref(f.id)).join(", ");
  const its = failed.length === 1 ? "its" : "their";
  const error = (failed[0] as { error: string }).error;
  if (unreadableRounds === 1) {
    console.log(
      `\n[round ${round}] couldn't read ${ids} from ${tracker.name} — keeping ${its} last state, trying again next round: ${error}`,
    );
    unreadableSaidAt = Date.now();
  } else if (Date.now() - unreadableSaidAt >= heartbeatMs) {
    console.log(
      `\n[round ${round}] still can't read ${ids} from ${tracker.name}, ${unreadableRounds} rounds now — keeping ${its} last state: ${error}`,
    );
    unreadableSaidAt = Date.now();
  }
  if (outageSince !== null && awakeSince(outageSince) >= trackerOutageMs) {
    return `${tracker.name} has not answered for ${duration(trackerOutageMs)}`;
  }
  return null;
}

/**
 * A parked ticket the tracker now reads closed was landed by hand, or closed
 * for some other reason: either way there is nothing left to retry. Left in
 * `parked`, it counted in every round's line and in the summary, and made a
 * run that had finished everything exit 1.
 */
function unparkClosed(tickets: Ticket[]): void {
  for (const t of tickets) {
    if (!t.open && parked.delete(t.id)) {
      console.log(
        `  ${ref(t.id)} was closed outside this run — no longer parked`,
      );
    }
  }
}

/**
 * Open, every blocker closed, nothing outside the set holding it, not already
 * up, and not already finished.
 *
 * That last clause is not redundant with `occupied`. A slice that has run
 * slice-done.sh has no live marker — that is the point of clearing it — so it
 * reads as unoccupied from here, and until it lands it is still open. Without
 * the check, a slice whose land is PARKED (red gates, a BLOCK verdict) would
 * be relaunched next round: a second session opened into a worktree the first
 * one may still be sitting in, to redo work that is already committed. The
 * ticket is finished; what it is waiting for is a land, not an agent.
 *
 * And not parked. Under --auto a slice can be finished with no marker at all
 * (`autoFinished`), so when its land parked, nothing above held it back: it
 * was relaunched the same round, into the worktree whose land had just
 * failed. A parked ticket comes back through `isParked`, which the landing
 * filter asks earlier in the round, so one that is due a retry has already
 * been taken off `parked` by the time this reads it.
 *
 * And not parked on the DB lock while it is held (`lockHeld` is this round's
 * reading of it): see `isWaitingOnLock`. A slice that exited on a refused
 * claim is relaunched the round the lock frees, not every round until then.
 *
 * And not while a rebase or merge is in progress in its worktree
 * (`inProgress`): a session opened there would work on top of someone's
 * half-finished fix.
 *
 * And not a person's ticket (`humanLabel`), named or not, nor a `paused` one,
 * nor, while the run drains, one that has no worktree yet. Nor one that
 * `startCheck` refused, which is looked at here and not in `mayStart`, because
 * what it is asked about again is what `mayStart` lets through (`toAsk`).
 *
 * Last, `exclusiveLockLabel` tickets are a group of size one: while one is in
 * flight (see `exclusiveInFlight`) only that one may be relaunched, and with
 * none in flight only the first of them may start. Without this, two
 * labelled tickets in one round both open a session, both reach `db-lock.sh
 * claim`, and the loser exits having done nothing but be refused.
 *
 * In the order of the run's list, which is the plan's, with what another repo
 * waits for in front (`moveWaitedFor`), until `azelf first` moves one. But the
 * tickets that already have a worktree first: the caller gives out the free slots
 * from the front. A slice sent back after red gates can hold the DB lock, and a
 * new ticket that took the only slot would wait for that lock while the slice
 * waited for the slot. And a new ticket can be held for disk
 * space, which only a land frees, or for a lockfile on the base: behind the
 * others, it takes no slot that one of them could use.
 *
 * Without what this round has `tried` to prep already. Left out here and not by the
 * caller, so that the next labelled ticket gets the turn of one that failed.
 */
function runnable(
  tickets: Ticket[],
  lockHeld: boolean,
  tried: ReadonlySet<TicketId> = new Set(),
): Ticket[] {
  const flying = exclusiveInFlight(tickets);
  let exclusiveTaken = false;
  const ready = tickets.filter(
    (t) =>
      !tried.has(t.id) &&
      !occupied(t.id) &&
      !refused.has(t.id) &&
      mayStart(t, tickets, lockHeld),
  );
  const startable = ready.filter((t) => {
    if (!t.exclusive) return true;
    if (flying) return t.id === flying.id;
    if (exclusiveTaken) return false;
    exclusiveTaken = true;
    return true;
  });
  return [
    ...startable.filter((t) => hasWorktree(t.id)),
    ...startable.filter((t) => !hasWorktree(t.id)),
  ];
}

/**
 * `runnable` for one ticket, without its session, `startCheck` and the exclusive
 * group: would it be started if no session were open in it? `whyHeldBack` says
 * these conditions in words.
 */
function mayStart(t: Ticket, tickets: Ticket[], lockHeld: boolean): boolean {
  return (
    t.open &&
    !isReadyToLand(t.id) &&
    !parked.has(t.id) &&
    !paused.has(t.id) &&
    !(draining && !hasWorktree(t.id)) &&
    !handsOff(t.id) &&
    !hasLandRecord(t.id) &&
    !(lockHeld && isWaitingOnLock(t.id)) &&
    !t.human &&
    t.foreignBlockers.length === 0 &&
    t.blockedBy.every((b) => tickets.some((o) => o.id === b && !o.open))
  );
}

/**
 * Open tickets that wait on a person: one carrying `humanLabel`, one held by
 * an outside blocker that does, and one whose open blocker in the set waits
 * on a person, however far down the chain.
 */
const waitingOnHuman = (tickets: Ticket[]): Set<TicketId> =>
  waitingOn(tickets, (t) => t.human || t.foreignHuman.length > 0);

/**
 * The tickets that are paused or that `startCheck` refused, and the open ones
 * that wait on one the same way.
 */
const waitingOnKeptBack = (tickets: Ticket[]): Set<TicketId> =>
  waitingOn(tickets, (t) => paused.has(t.id) || refused.has(t.id));

/** Open tickets for which `self` holds, or that are blocked by one, however deep. */
function waitingOn(
  tickets: Ticket[],
  self: (t: Ticket) => boolean,
): Set<TicketId> {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const memo = new Map<TicketId, boolean>();
  const waits = (t: Ticket): boolean => {
    const hit = memo.get(t.id);
    if (hit !== undefined) return hit;
    const w =
      self(t) ||
      t.blockedBy.some((b) => {
        const o = byId.get(b);
        return o?.open === true && waits(o);
      });
    memo.set(t.id, w);
    return w;
  };
  return new Set(tickets.filter((t) => t.open && waits(t)).map((t) => t.id));
}

/**
 * The labelled ticket holding the group's one slot: open, and occupied or
 * with a worktree. A worktree is the test, not a session, because every state
 * between the first launch and the land counts — running, done and waiting
 * on a land, parked, crashed, refused at the claim — and in all of them its
 * migration is not on the base branch yet. A land removes the worktree and
 * closes the ticket, which is what frees the slot.
 *
 * Not one that is parked because no session came up in it, or because its sessions
 * left without finishing or crashed, with no commit and a clean tree. Nothing was
 * done in it, and the others of the group would wait for it until someone looked.
 * One with work in it keeps the slot.
 *
 * Two can have a worktree, when one was prepped by hand or before the label was
 * set, or is taken up again after such a park. The first in the list has the slot
 * then, and whichever has it keeps it (`labelHolder`), also when `azelf first` or a
 * ticket in another repo puts the other one in front: the slot would otherwise
 * change hands, and the other would start beside a session that still works.
 *
 * The worktree is looked for first, because `occupied` clears a dead session's
 * marker, and the plan asks this too (`moveWaitedFor`): `--plan` only reads.
 */
const exclusiveInFlight = (tickets: Ticket[]): Ticket | undefined => {
  const inFlight = tickets.filter(
    (t) =>
      t.exclusive &&
      t.open &&
      (hasWorktree(t.id) || occupied(t.id)) &&
      !parkedUnworked(t.id),
  );
  const holder = inFlight.find((t) => t.id === labelHolder) ?? inFlight[0];
  labelHolder = holder?.id;
  return holder;
};

/** Parked before there was anything to land, and no session did anything in it. */
const parkedUnworked = (n: TicketId): boolean => {
  const kind = parked.get(n)?.kind;
  return (
    kind !== undefined &&
    startsAgain(kind) &&
    !occupied(n) &&
    commitsAhead(n) === 0 &&
    isClean(n)
  );
};

// ─── disk ─────────────────────────────────────────────────────────────────

/**
 * Free space where this ticket's worktree goes, in GB, or null when it cannot
 * be read. Measured on the nearest directory that exists, since the worktree
 * itself does not yet, and a `worktreeDir` with `{n}` in a directory name
 * does not have its parent yet either.
 */
function freeGbFor(n: TicketId): number | null {
  let dir = dirname(worktreeFor(n));
  while (!existsSync(dir)) {
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  try {
    const s = statfsSync(dir);
    return (s.bavail * s.bsize) / 1e9;
  } catch {
    return null;
  }
}

const gb = (n: number) => `${n.toFixed(1)} GB`;

/**
 * Below `minFreeDiskGb` at the last check. Printed on the way down and on the
 * way up, not every time it is checked, which is before every prep.
 */
let diskHeld = false;

/**
 * Is there room to prep a new worktree for this ticket? Asked before each
 * prep that creates one, not once per round: one round can start several
 * slices, and each is a checkout and a `node_modules`.
 *
 * WHY THIS EXISTS. On consumer-a a prep failed with ENOSPC partway through
 * `bun install`, and the next round tried it again, and the next. Each retry
 * left another half-built worktree until the machine restarted with four
 * sessions open. Landing is what frees space here, since each land removes a
 * worktree, so a held start waits for that and lands are never held.
 *
 * A reading that fails is room: the check protects the disk, and a
 * filesystem statfs cannot read is no reason to stop a wave.
 */
function roomToPrep(n: TicketId): boolean {
  if (minFreeDiskGb <= 0) return true;
  const free = freeGbFor(n);
  if (free === null) return true;
  const low = free < minFreeDiskGb;
  if (low && !diskHeld) {
    console.log(
      `  disk: ${gb(
        free,
      )} free where the worktrees go, below minFreeDiskGb (${minFreeDiskGb}) — starting nothing until there is more. Landing carries on, and each land removes a worktree.`,
    );
  } else if (!low && diskHeld) {
    console.log(
      `  disk: ${gb(
        free,
      )} free again, above minFreeDiskGb (${minFreeDiskGb}) — starting slices again.`,
    );
  }
  diskHeld = low;
  return !low;
}

/**
 * A prep that failed after creating its worktree leaves one behind: a
 * checkout, the files provisioning copied, and part of a `node_modules`. On
 * consumer-a one was 2.4 GB, and each retry added another. Removed with
 * `--force`, because what makes it dirty is the prep's own copying and
 * installing.
 *
 * With its branch, when the prep has just made that too (`madeBranch`) and there is
 * no commit on it. The next prep would check it out again and sit on the base as
 * it was: a ticket went on failing there after the base had been repaired. A branch
 * from before, or one resumed from origin with commits, stays.
 * (slice-session.sh removes both itself when the base's lockfile is what failed,
 * and then there is nothing left here to do.)
 *
 * Only for a worktree this prep created: the caller checks it was not there
 * before. One that was is a reused worktree, and someone's work may be in it.
 *
 * Nor one with a live session. Someone started the ticket by hand while the prep was
 * in `git worktree add`. That session claimed the new worktree, and the prep failed
 * because it was refused.
 */
function removeHalfPrepped(n: TicketId, madeBranch: boolean): void {
  if (!hasWorktree(n) || liveSession(n) !== null) return;
  const { ok, out } = run(
    ["git", "worktree", "remove", "--force", worktreeFor(n)],
    { allowFail: true },
  );
  console.log(
    ok
      ? `  removed the half-prepped worktree for ${ref(
          n,
        )} — it held nothing but a partial install`
      : `  ! could not remove the half-prepped worktree at ${worktreeFor(
          n,
        )}: ${out.trim()}`,
  );
  if (!ok || !madeBranch) return;
  const branch = branchFor(n);
  const own = run(
    [
      "git",
      "rev-list",
      "--count",
      `refs/heads/${branch}`,
      "--not",
      ...[
        `refs/heads/${baseBranch}`,
        `refs/remotes/origin/${baseBranch}`,
      ].filter(hasRef),
    ],
    { allowFail: true },
  );
  if (!own.ok || own.out.trim() !== "0") return;
  if (run(["git", "branch", "-q", "-D", branch], { allowFail: true }).ok) {
    console.log(
      `  and its branch ${branch}, which had no commit, so the next start is cut from ${baseBranch} as it is then`,
    );
  }
}

const hasRef = (name: string): boolean =>
  run(["git", "show-ref", "--verify", "--quiet", name], { allowFail: true }).ok;

// ─── a base whose lockfile does not match ─────────────────────────────────

/**
 * The base commit on which a prep found that the lockfile does not match
 * package.json, and the lockfile's name. While it is set, no new worktree is
 * prepped: each would fail as that one did, whatever its ticket is. On
 * 2026-12-29 one such commit made every ticket left fail in every round, and the
 * run never ended.
 */
let baseStale: { at: string; lockfile: string } | null = null;

/** The commit a new worktree is cut from now, as slice-session.sh picks it. */
function cutTip(): string {
  const local = `refs/heads/${baseBranch}`;
  const origin = `refs/remotes/origin/${baseBranch}`;
  const behind =
    hasRef(origin) &&
    (!hasRef(local) ||
      run(["git", "merge-base", "--is-ancestor", local, origin], {
        allowFail: true,
      }).ok);
  return run(["git", "rev-parse", behind ? origin : local], {
    allowFail: true,
  }).out.trim();
}

/** What to do about it, to follow the lockfile's name and "does not match". */
const repairBase = (lockfile: string): string =>
  `run 'bun install' on ${baseBranch} and commit ${lockfile}`;

function noteBaseStale(): void {
  const at = cutTip();
  const lockfile = run(["git", "cat-file", "-e", `${at}:bun.lock`], {
    allowFail: true,
  }).ok
    ? "bun.lock"
    : "bun.lockb";
  baseStale = { at, lockfile };
  console.log(
    `  ${lockfile} does not match package.json on ${baseBranch} — starting nothing new until that is repaired: ${repairBase(
      lockfile,
    )}. Slices that have a worktree go on and land.`,
  );
}

/**
 * Does the base still hold back every new worktree? Tried again once it has moved,
 * but not for a commit that changes none of the files the answer is read from: every
 * land moves the base, and the same refusal would be printed after each.
 */
function baseHoldsStarts(): boolean {
  if (!baseStale) return false;
  const tip = cutTip();
  if (tip === baseStale.at) return true;
  const same = run(
    [
      "git",
      "diff",
      "--quiet",
      baseStale.at,
      tip,
      "--",
      ":(glob)**/package.json",
      "bun.lock",
      "bun.lockb",
      "bunfig.toml",
    ],
    { allowFail: true },
  ).ok;
  if (same) {
    baseStale.at = tip;
    return true;
  }
  console.log(
    `  package.json or ${baseStale.lockfile} changed on ${baseBranch} — trying to start slices again.`,
  );
  baseStale = null;
  return false;
}

// ─── launching ────────────────────────────────────────────────────────────

/**
 * The configured launcher, unless it cannot run here — then `manual`, and
 * the reason is printed in the banner. TERM_PROGRAM used to SELECT the
 * launcher; now the config selects and the sniff is the launcher's own
 * `problem()` check ("config says warp, this is not Warp"). The information
 * is kept; the decision moved.
 *
 * Decided once, at startup: the grace window is read every round, and a
 * launcher that came and went between rounds would make "never came up"
 * mean two different things.
 */
const launcherProblem = configuredLauncher.problem();
const launcher: Launcher = launcherProblem ? manual() : configuredLauncher;

/** The `effort:` labels of a ticket of this run. */
const effortLabels = (n: TicketId): string[] =>
  tickets.find((t) => t.id === n)?.effort ?? [];

/**
 * The effort level the next session of this ticket runs at, or null without
 * `effort` in the config. What is kept with the worktree, so a session that
 * replaces one gets the same level from any dispatcher; without that, what the
 * labels say now.
 */
function effortOf(n: TicketId): Kept | null {
  if (!defaultEffort) return null;
  return (
    (hasWorktree(n) ? readKept(worktreeFor(n)) : null) ??
    freshlyKept(decideEffort(effortLabels(n), defaultEffort))
  );
}

/** Keep that level from now on, and say which one it is and why. */
function startAtEffort(n: TicketId): void {
  const effort = effortOf(n);
  if (!effort || !defaultEffort) return;
  const wt = worktreeFor(n);
  const before = readKept(wt);
  const odd = before ? null : decideEffort(effortLabels(n), defaultEffort).odd;
  console.log(
    `  ${ref(n)} runs at effort ${effort.level} (${whence(effort)})${
      odd ? ` — ${odd}` : ""
    }`,
  );
  if (!before) keepEffort(n, effort);
}

function keepEffort(n: TicketId, effort: Kept): void {
  try {
    writeKept(worktreeFor(n), effort);
  } catch (e) {
    console.log(
      `  could not keep the effort level of ${ref(
        n,
      )}, so a session that replaces this one goes by the labels again: ${errorLine(
        e,
      )}`,
    );
  }
}

/**
 * One level up for the session that gets this slice back after a BLOCK, and a
 * sentence that says so. `block` is the review's attempt, whose first line is its
 * number and time: it raises the level once, however often `azelf relaunch` runs
 * before the session starts.
 *
 * `azelf relaunch` is a process of its own, without a plan, so the labels of a
 * slice that has no level yet are read from the tracker here.
 *
 * The flags parked for the hook are corrected too, or a session started by hand
 * in that worktree would read the old level from them.
 */
function raiseEffort(n: TicketId, block: string): string {
  if (!defaultEffort) return "";
  const wt = worktreeFor(n);
  let was = readKept(wt);
  if (!was) {
    let words: string[] = [];
    try {
      words = effortWords(tracker.get(n).labels);
    } catch {
      // The default then, as for a ticket without a label.
    }
    was = freshlyKept(decideEffort(words, defaultEffort));
  }
  const now = raisedAfter(was, firstLine(block));
  keepEffort(n, now);
  const parkedFlags = join(wt, ".slice-flags");
  try {
    const flags = readFileSync(parkedFlags, "utf8");
    writeFileSync(
      parkedFlags,
      flags.replace(/^--effort .*$/m, `--effort ${now.level}`),
    );
  } catch {
    // Not a launcher that parks them.
  }
  return ` Its next session runs at effort ${now.level} (${whence(now)}).`;
}

/** The record of what each level cost: see slice-effort.ts. */
const EFFORT_RECORD = join(".slice-reviews", "effort.tsv");

/** This slice's line, or null without `effort`. Never throws: a land is waiting. */
function effortLine(n: TicketId, outcome: Row["outcome"]): Row | null {
  if (!defaultEffort) return null;
  const wt = worktreeFor(n);
  let used = { sessions: null, reviews: null } as ReturnType<typeof tokensIn>;
  try {
    used = tokensIn(transcriptDir(wt));
  } catch {
    // Empty columns.
  }
  return effortRow(n, outcome, wt, used);
}

function recordEffort(line: Row | null, finishing = false): void {
  if (!line) return;
  try {
    addRow(join(repoRoot, EFFORT_RECORD), line, finishing);
  } catch (e) {
    console.log(
      `  could not note ${ref(line.ticket)} in ${EFFORT_RECORD}: ${errorLine(
        e,
      )}`,
    );
  }
}

/** For the options of a review or a resolver: never the ticket's own level. */
const atReviewEffort = reviewEffort ? { effort: reviewEffort } : {};

/**
 * Every launcher runs the ordinary `slice-session.sh <n> <flags>`: prep
 * already happened, so it reuses the worktree and goes almost straight to
 * the session — one launch path, not two that can drift. The flags are on
 * the command line here; a launcher that cannot carry a command (Warp's
 * tab path) gets them from the `.slice-flags` file prep parked instead.
 *
 * `--named` for a ticket named on the command line without the ready label:
 * the plan said it runs because you named it, and the session's own label
 * check would otherwise refuse it at every prep.
 */
const flagsFor = (n: TicketId): string[] => {
  const effort = effortOf(n);
  return [
    ...sessionFlags,
    ...(unlabelled.includes(n) ? ["--named"] : []),
    ...(effort ? ["--effort", effort.level] : []),
  ];
};
const sessionFor = (n: TicketId): Session => ({
  id: n,
  ref: ref(n),
  dir: worktreeFor(n),
  cmd: [`${repoRoot}/scripts/slice-session.sh`, n, ...flagsFor(n)],
});

/**
 * A launch that throws — `open` not found, tmux's server gone — falls back to
 * printing the commands: the worktrees are prepped, and a session a human
 * starts by hand is the same session. What was attempted and why it failed
 * is printed first, so the fallback is never mistaken for the plan.
 */
function openSessions(ids: TicketId[]): void {
  const sessions = ids.map(sessionFor);
  let printed = launcher.name === "manual";
  lastTryAt = Date.now();
  for (const id of ids) {
    launchedAt.set(id, Date.now());
    upCounted.delete(id);
    endedForLock.delete(id);
    forgetStart(worktreeFor(id));
  }
  let lines: string[];
  try {
    lines = launcher.open(sessions);
  } catch (e) {
    console.log(
      `  ! ${launcher.name} could not open the sessions: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    lines = manual().open(sessions);
    printed = true;
  }
  for (const id of ids) {
    if (printed) toPaste.add(id);
    else toPaste.delete(id);
  }
  for (const line of lines) console.log(`  ${line}`);
}

// ─── starts that fail whatever the ticket ─────────────────────────────────

/**
 * The tickets whose start failed since a session last came up, the longest ago
 * first. With two of them it is the launcher, or something else every start needs,
 * and not the tickets. Each used to be parked after three windows all the same, and
 * the next ones after it: an outage of some minutes used up the plan.
 *
 * `before` is how many failed starts the ticket had when this row began, and
 * `reason` the text for its park line, given the number of them.
 */
type FailedStart = {
  before: number;
  how: string;
  reason: (count: number) => string;
};
const failedInARow = new Map<TicketId, FailedStart>();
/**
 * Since when there are two. Not since the first failed: that can be hours ago, with
 * every slot taken in between, and then nothing would be tried at all.
 */
let failingStartsSince = 0;
/** When a session was last seen to have come up, and which launches were counted. */
let lastUpAt = 0;
const upCounted = new Set<TicketId>();
/** When a start was last tried, failed preps included. */
let lastTryAt = 0;
let saidNoneComesUp = false;
let saidGivenUp = false;

/**
 * How long the run goes on trying. As long as for a tracker that does not answer.
 * In seconds, so a test can make it short.
 */
const startOutageMs =
  Number(process.env.SLICE_START_OUTAGE_SECONDS ?? 1800) * 1000;

/** Do starts fail whatever the ticket is? None is parked for its start then. */
const noneComesUp = (): boolean => failedInARow.size >= 2;

/** The same for sessions that came up: does the agent of each crash (`noteCrashes`)? */
const noneLasts = (): boolean => crashedInARow.size >= 2;

/** Is it no use to start a ticket in every free slot? */
const startsFail = (): boolean => noneComesUp() || noneLasts();

/** Has that lasted too long? A sleep starts the time again: nothing was tried in it. */
const noneCameUpInTime = (): boolean =>
  noneComesUp() && awakeSince(failingStartsSince) >= startOutageMs;
const noneLastedInTime = (): boolean =>
  noneLasts() && awakeSince(crashingSince) >= startOutageMs;
const startsGivenUp = (): boolean => noneCameUpInTime() || noneLastedInTime();

/**
 * Is it time for the next try? One per window of the launcher: a launch has its
 * answer by then, and a prep that fails at once is not tried every round.
 */
const startsMayTry = (): boolean =>
  !startsGivenUp() && Date.now() - lastTryAt >= launcher.startingGraceMs;

/**
 * Note a start that failed. `at` is when it was tried: while its window was open a
 * session of another ticket may have come up, and then the launcher works.
 *
 * Not under `manual()`, where a session comes up when a person pastes its command,
 * and says nothing about a prep that failed.
 */
function noteFailedStart(
  id: TicketId,
  at: number,
  how: string,
  reason: (count: number) => string,
): void {
  upCounted.delete(id);
  if (launcher.name === "manual" || at <= lastUpAt) return;
  const known = noneComesUp();
  const before = failedInARow.get(id)?.before ?? failedStarts.get(id) ?? 0;
  // To the end of the row, which is the order they are tried again in.
  failedInARow.delete(id);
  failedInARow.set(id, { before, how, reason });
  if (!known && noneComesUp()) failingStartsSince = Date.now();
}

/** Say once that no session comes up, and take back the parks that this row made. */
function sayNoneComesUp(): void {
  if (!noneComesUp() || saidNoneComesUp) return;
  saidNoneComesUp = true;
  const ids = [...failedInARow.keys()];
  console.log(
    `\n[round ${round}] no session comes up at all — the starts of ${ids
      .map(ref)
      .join(
        ", ",
      )} failed one after the other, and none came up in between. That is not the tickets, so none is parked for it. Trying one ticket every ${duration(
      launcher.startingGraceMs,
    )} until one comes up, for ${duration(
      startOutageMs,
    )}:${failedStartLines()}`,
  );
  for (const id of ids) {
    if (parked.get(id)?.kind !== "start") continue;
    parked.delete(id);
    console.log(`  ${ref(id)} is no longer parked`);
  }
}

/** The tickets of the row with how each start failed, one indented line each. */
const failedStartLines = (): string =>
  [...failedInARow].map(([id, f]) => `\n    ${ref(id)}: ${f.how}`).join("");

/**
 * A session came up, so the launcher works. When it did not before, the starts that
 * failed meanwhile count as one each. Their own fault or the outage's cannot be told
 * apart, and a ticket that fails each time while others come up is parked in the end.
 */
function noteCameUp(t: Ticket): void {
  lastUpAt = Date.now();
  const outage = noneComesUp();
  const row = [...failedInARow];
  failedInARow.clear();
  saidNoneComesUp = false;
  saidGivenUp = false;
  if (!outage) return;
  console.log(
    `\n[round ${round}] the session of ${ref(
      t.id,
    )} came up — starting tickets again as before`,
  );
  for (const [id, f] of row) {
    const o = tickets.find((x) => x.id === id);
    if (!o?.open || id === t.id || occupied(id)) continue;
    const count = f.before + 1;
    if (count >= MAX_FAILED_STARTS) parkUnstarted(o, f.reason(count));
    else failedStarts.set(id, count);
  }
}

/**
 * Look for sessions that came up, once per launch: one whose agent has gone again
 * stays in `launchedAt`. Also for a ticket of the row, which a person can have
 * started by hand. Before the round's land too: a slice that was done within a round
 * is landed before `noteStarts` looks, and its worktree says no more then. And once
 * more for the slice that is about to land, which can have done all of it since.
 */
function noteUps(tickets: Ticket[]): void {
  for (const t of tickets) {
    if (!t.open || upCounted.has(t.id)) continue;
    if (!launchedAt.has(t.id) && !failedInARow.has(t.id)) continue;
    if (!cameUp(t.id)) continue;
    upCounted.add(t.id);
    failedStarts.delete(t.id);
    noteCameUp(t);
  }
}

/**
 * While no session comes up, or none lasts, the order for the one try: a ticket whose
 * start has not failed yet, until three have, and then the one that failed longest ago. Two
 * tickets can each be broken in their own way, and only a third can show that. But
 * each new one costs a worktree, and once more than two fail it does not matter
 * which is tried. Where no new worktree can be made, those that have one.
 */
function inTryOrder(ready: Ticket[]): Ticket[] {
  if (!startsFail()) return ready;
  const row = noneComesUp() ? failedInARow : crashedInARow;
  const again = [...row.keys()].flatMap((id) =>
    ready.filter((t) => t.id === id),
  );
  const others = ready.filter((t) => !row.has(t.id));
  return row.size < 3 && !diskHeld && !baseStale
    ? [...others, ...again]
    : [...again, ...others];
}

/**
 * Did the last start of this slice come up? Its own record says so
 * (slice-start.ts). `.slice-live` is there from the claim on, so a round can see
 * a session in a start that is about to fail. Without a record, from a
 * slice-session.sh older than it, the marker is all there is.
 *
 * One that was still `opening` and has no session now was killed with its tab, or
 * it would have written how it ended. That is no failed start. The session is
 * asked first, because a start that fails writes its record before it lets go of
 * `.slice-live`.
 */
function cameUp(n: TicketId): boolean {
  const live = hasSession(n);
  const start = lastStart(worktreeFor(n));
  if (start === null) return live;
  return start.state === "open" || (start.state === "opening" && !live);
}

/**
 * The launches that have an answer by now: a session that came up, or a window
 * that ran out without one. Called each round before anything is started. It used
 * to be read after the starts, and with a free slot the slice had been started
 * again by then, so its new launch hid that the last one had failed: on
 * 2026-12-29 a slice-session.sh that ended with an error got a new tab every two
 * minutes, and the run said nothing about it.
 *
 * An agent that came up and has gone by the time a round looks is no failed start.
 * Its launch keeps the slice until the window is over, as before.
 *
 * MAX_FAILED_STARTS in a row park the slice: the next one would end the same way,
 * and its slot is another ticket's. Not where the command was printed for a
 * person, who may not have pasted it yet, and not while no session comes up at all
 * (`noneComesUp`), which is asked once every start of the round has been read.
 */
function noteStarts(tickets: Ticket[]): void {
  for (const id of failedInARow.keys()) {
    if (!tickets.some((t) => t.id === id && t.open)) failedInARow.delete(id);
  }
  if (!noneComesUp()) saidNoneComesUp = false;
  noteUps(tickets);
  for (const t of tickets) {
    const kind = parked.get(t.id)?.kind;
    // `awaitingLand` asks it for the slices that have a worktree.
    if (t.open && !hasWorktree(t.id) && (!kind || startsAgain(kind))) {
      isParked(t.id);
    }
    const byStart = parked.get(t.id)?.kind === "start";
    if (!t.open || !(launchedAt.has(t.id) || byStart)) continue;
    if (!cameUp(t.id)) continue;
    failedStarts.delete(t.id);
    if (hasSession(t.id)) launchedAt.delete(t.id);
    // Started by hand, as the park line says.
    if (byStart) {
      parked.delete(t.id);
      console.log(`  ${ref(t.id)}: its session came up — no longer parked`);
    }
  }
  // `occupied` holds a launch until its window is over, and a slice-session.sh
  // still on its way to its marker for as long as it runs. A slice that was
  // marked done came up.
  const failed: (() => void)[] = [];
  for (const t of idleWorktrees(tickets)) {
    const at = launchedAt.get(t.id);
    if (at === undefined) continue;
    launchedAt.delete(t.id);
    if (cameUp(t.id) || endedForLock.has(t.id)) continue;
    const start = lastStart(worktreeFor(t.id));
    const said = start?.state === "failed" ? start.said.map(printable) : [];
    const lines = said.map((l) => `\n       ${l}`).join("");
    const how = howItEnded(start);
    const launched = `[round ${round}] never came up: ${ref(
      t.id,
    )} — launched via ${launcher.name} over ${Math.round(
      launcher.startingGraceMs / 1000,
    )}s ago and ${how}`;
    const next = `. Check where it should have opened; it will be relaunched.${lines}`;
    if (toPaste.has(t.id)) {
      console.log(`${launched}${next}`);
      continue;
    }
    const reason = (count: number) =>
      `no session came up in ${count} starts in a row: ${how}. Look at its tab, or start it by hand, which shows the error: ${byHand(
        t.id,
      )}${lines}`;
    noteFailedStart(t.id, at, `${how}${lines}`, reason);
    failed.push(() => {
      const count = (failedStarts.get(t.id) ?? 0) + 1;
      if (count >= MAX_FAILED_STARTS) {
        parkUnstarted(t, reason(count));
        return;
      }
      failedStarts.set(t.id, count);
      console.log(
        `${launched} (start ${count} of ${MAX_FAILED_STARTS} before it is parked)${next}`,
      );
    });
  }
  if (noneComesUp()) sayNoneComesUp();
  else for (const count of failed) count();
}

// ─── agents that crash whatever the ticket ────────────────────────────────

/**
 * The tickets whose agent crashed since a session last got through, the longest ago
 * first. As with the starts that fail (`failedInARow`), two of them mean the machine
 * or the agent's service and not the tickets: with no memory left, or the service
 * down, each ticket in turn would be parked after three crashes, all within minutes.
 *
 * `before` is how many crashes the ticket had when this row began.
 */
type CrashedAgent = { before: number; last: Crashes };
const crashedInARow = new Map<TicketId, CrashedAgent>();
/** Since when there are two. */
let crashingSince = 0;
/** What crashed before this is no part of a row. At first: what an earlier run saw. */
let lastLastedAt = Date.now();
let saidNoneLasts = false;

/** When the session that is open in this slice claimed it, or null without one. */
function openSince(n: TicketId): number | null {
  if (!hasSession(n)) return null;
  try {
    return statSync(join(worktreeFor(n), LIVE_MARKER)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * When this slice last showed that an agent can get through a session, or null.
 *
 * That a session came up shows nothing here, and neither does a commit: an agent can
 * make one and crash each time. So it is one that is marked done, or ended with 0, or
 * has been open for twice as long as any agent of the row was. The last counts from
 * when it was opened, because it says nothing about a crash after that.
 */
function lastedAt(n: TicketId): number | null {
  const times: number[] = [];
  const well = endedWellAt(worktreeFor(n));
  if (well !== null) times.push(well);
  try {
    times.push(statSync(join(worktreeFor(n), READY_MARKER)).mtimeMs);
  } catch {
    // Not done.
  }
  const since = openSince(n);
  if (since !== null && crashedInARow.size > 0) {
    // A second more, since the record has whole ones.
    const longest =
      Math.max(...[...crashedInARow.values()].map((c) => c.last.lastedMs)) +
      1000;
    if (awakeSince(since) >= Math.max(2 * longest, launcher.startingGraceMs)) {
      times.push(since);
    }
  }
  return times.length ? Math.max(...times) : null;
}

/**
 * Look for sessions that got through. When none did before, the crashes meanwhile
 * count as one for each ticket, as failed starts do (`noteCameUp`). Before the
 * round's land as well, which takes the worktree with what it says.
 */
function noteLasting(tickets: Ticket[]): void {
  if (!autoLand) return;
  for (const t of tickets) {
    if (!t.open || !hasWorktree(t.id)) continue;
    const at = lastedAt(t.id);
    if (at === null || at <= lastLastedAt) continue;
    lastLastedAt = at;
    const outage = noneLasts();
    const row = [...crashedInARow];
    for (const [id, c] of row) {
      if (c.last.endedAt <= at) crashedInARow.delete(id);
    }
    if (!outage || noneLasts()) continue;
    saidNoneLasts = false;
    saidGivenUp = false;
    console.log(
      `\n[round ${round}] the session of ${ref(
        t.id,
      )} did not crash — starting tickets again as before`,
    );
    for (const [id, c] of row) {
      if (id !== t.id && hasWorktree(id)) {
        setCrashCount(worktreeFor(id), c.before + 1);
      }
    }
  }
}

/**
 * Under --auto, look for agents that crashed after they had come up. slice-session.sh
 * counts those per slice (`count_crash`), and `noteUnfinished` parks one with
 * MAX_CRASHES in a row. Not while every agent crashes: the count of a ticket then
 * stays what it was before, and a park that this row made is taken back.
 */
function noteCrashes(tickets: Ticket[]): void {
  if (!autoLand) return;
  noteLasting(tickets);
  for (const id of crashedInARow.keys()) {
    if (!tickets.some((t) => t.id === id && t.open)) crashedInARow.delete(id);
  }
  const known = noneLasts();
  const crashed = tickets
    .filter((t) => t.open && hasWorktree(t.id))
    .flatMap((t) => {
      const last = crashesOf(worktreeFor(t.id));
      return last ? [{ id: t.id, last }] : [];
    })
    .filter(
      ({ id, last }) =>
        last.endedAt > lastLastedAt &&
        last.endedAt !== crashedInARow.get(id)?.last.endedAt,
    )
    .sort((a, b) => a.last.endedAt - b.last.endedAt);
  for (const { id, last } of crashed) {
    // Fewer than before when it made a new commit in between.
    const before = Math.min(
      crashedInARow.get(id)?.before ?? Number.POSITIVE_INFINITY,
      Math.max(0, last.count - 1),
    );
    // To the end of the row, which is the order they are tried again in.
    crashedInARow.delete(id);
    crashedInARow.set(id, { before, last });
  }
  if (!noneLasts()) {
    saidNoneLasts = false;
    return;
  }
  if (!known) crashingSince = Date.now();
  for (const [id, c] of crashedInARow) {
    const wt = worktreeFor(id);
    // Not every round: a session can be writing its own crash down.
    if (crashesOf(wt)?.count !== c.before) setCrashCount(wt, c.before);
  }
  if (saidNoneLasts) return;
  saidNoneLasts = true;
  const ids = [...crashedInARow.keys()];
  console.log(
    `\n[round ${round}] every agent crashes — the sessions of ${ids
      .map(ref)
      .join(
        ", ",
      )} crashed one after the other, and none got through in between. That is not the tickets, so none is parked for it. Trying one ticket at a time until one gets through, for ${duration(
      startOutageMs,
    )}:${crashedLines()}`,
  );
  for (const id of ids) {
    if (parked.get(id)?.kind !== "crash") continue;
    parked.delete(id);
    console.log(`  ${ref(id)} is no longer parked`);
  }
}

/** The tickets of the row with how each agent ended, one indented line each. */
const crashedLines = (): string =>
  [...crashedInARow]
    .map(([id, c]) => `\n    ${ref(id)}: its agent ${crashSaid(c.last)}`)
    .join("");

const crashSaid = (c: Crashes): string =>
  howItCrashed(
    c,
    c.lastedMs < 60_000 ? `${c.lastedMs / 1000}s` : duration(c.lastedMs),
  );

/** Is the one try of a row of crashes still open? */
const tryIsOpen = (tickets: Ticket[]): boolean =>
  noneLasts() &&
  tickets.some((t) => t.open && (openSince(t.id) ?? 0) > crashingSince);

/**
 * What only the next round can say of this slice, because it changed in the middle
 * of this one:
 *  - the window of its launch ran out after `noteStarts` looked. Started again now,
 *    that launch would never be reported or counted.
 *  - under --auto its session ended, finished, after this round looked for lands. It
 *    is to land, not to be started again.
 *  - or it ended unfinished, or crashed, after `noteUnfinished` looked, and is to be
 *    parked.
 */
const nextRoundSays = (n: TicketId) =>
  hasWorktree(n) &&
  (launchedAt.has(n) ||
    (autoLand &&
      (autoFinished(n) || leftTooOften(n) || crashedTooOften(n) !== null)));

const leftTooOften = (n: TicketId) =>
  unfinishedSessions(worktreeFor(n)) >= MAX_UNFINISHED;

/** The crashes of a slice that has had too many of them, else null. */
function crashedTooOften(n: TicketId): Crashes | null {
  const crashes = crashesOf(worktreeFor(n));
  return crashes && crashes.count >= MAX_CRASHES ? crashes : null;
}

/** The uncommitted files of a slice for a sentence: the first few, and how many more. */
function uncommittedSaid(n: TicketId): string {
  const files = run(["git", "status", "--porcelain"], {
    cwd: worktreeFor(n),
    allowFail: true,
  })
    .out.split("\n")
    // `run` trims its output, and with it the first line's leading space.
    .map((l) => printable(l.trim().replace(/^\S+\s+/, "")))
    .filter(Boolean);
  if (files.length === 0) return "Nothing is uncommitted";
  const more = files.length - 5;
  return `Uncommitted: ${files.slice(0, 5).join(", ")}${
    more > 0 ? ` and ${more} more` : ""
  }`;
}

/**
 * Under --auto, park the slices whose sessions left without finishing
 * MAX_UNFINISHED times in a row (slice-unfinished.ts). The next one would meet the
 * same red gate, as a whole session, and its slot is another ticket's.
 *
 * And those whose agent crashed MAX_CRASHES times in a row, for the same reason.
 *
 * Only what would be started now, so a slice that waits for something else is not
 * parked on top of that. The count starts again with the park: whatever takes the
 * slice up again, this run or the next one, gives it as many sessions as before.
 *
 * A parked one with a session in it was started by hand, and is this run's again.
 * Also when that session is over already and marked the slice done.
 */
function noteUnfinished(tickets: Ticket[], lockHeld: boolean): void {
  if (!autoLand) return;
  for (const t of tickets) {
    if (!t.open || !hasWorktree(t.id)) continue;
    const kind = parked.get(t.id)?.kind;
    if (kind === "unfinished" || kind === "crash") {
      if (!hasSession(t.id) && !isReadyToLand(t.id)) continue;
      parked.delete(t.id);
      console.log(
        `  ${ref(t.id)}: a session was started in it — no longer parked`,
      );
      continue;
    }
    if (occupied(t.id) || !mayStart(t, tickets, lockHeld)) continue;
    const wt = worktreeFor(t.id);
    const transcripts = transcriptDir(wt);
    const crashes = noneLasts() ? null : crashedTooOften(t.id);
    if (crashes) {
      setCrashCount(wt, 0);
      parkUnstarted(
        t,
        `its agent crashed ${
          crashes.count
        } times in a row, with no new commit in between. The last one ${crashSaid(
          crashes,
        )}. ${uncommittedSaid(
          t.id,
        )}. Look at its tab, if it is still open, and at git status and git diff in its worktree${
          transcripts ? `, and at what the sessions did in ${transcripts}` : ""
        }`,
        "crash",
      );
      recordEffort(effortLine(t.id, "parked"));
      continue;
    }
    const times = unfinishedSessions(wt);
    if (times < MAX_UNFINISHED) continue;
    restartUnfinishedCount(wt);
    const said = firstLine(finishedSaid(t.id)?.report ?? "");
    parkUnstarted(
      t,
      `its session ended ${
        times === 2 ? "twice" : `${times} times`
      } in a row without finishing: not marked done, no new commit, not handed over. ${uncommittedSaid(
        t.id,
      )}.${
        said ? ` The last one said: ${printable(said)}` : ""
      } A gate it could not get green is the usual reason: look at git status and git diff in its worktree${
        transcripts ? `, and at what the sessions did in ${transcripts}` : ""
      }`,
      "unfinished",
    );
    recordEffort(effortLine(t.id, "parked"));
  }
}

/**
 * What a person types to see a start fail: what the launcher ran. The autostart
 * hook runs the worktree's own slice-session.sh, which can be another version
 * than the main checkout's, and has its flags from `.slice-flags`.
 */
const byHand = (n: TicketId): string =>
  hasWorktree(n)
    ? `${shellLine(["cd", worktreeFor(n)])} && ${shellLine(
        launcher.starts === "marker"
          ? ["./scripts/slice-session.sh", n]
          : sessionFor(n).cmd,
      )}`
    : `${shellLine(["cd", repoRoot])} && ${shellLine(sessionFor(n).cmd)}`;

/**
 * A prep that failed is a start that did not come up, and MAX_FAILED_STARTS of
 * those in a row park the ticket. It used to be tried again in every round for as
 * long as the run went on, because only launches were counted.
 *
 * Not while the tracker cannot be read: slice-session.sh asks it too, and an outage
 * the run waits out would park every ticket left. Nor while no start works at all
 * (`noneComesUp`), such as when no package can be downloaded.
 *
 * In a worktree from before, the record of the last start is an earlier session's,
 * and a prep writes none. Left there, its `open` would be read as the answer to the
 * park, and `noteStarts` would take the slice up again in the next round, for as
 * long as the run goes on.
 */
function prepFailed(t: Ticket, status: number | null): void {
  if (hasWorktree(t.id)) forgetStart(worktreeFor(t.id));
  const said = prepSaid(commonDir(), t.id).map(printable);
  const failed = `  ! ${ref(t.id)} failed to prep — skipping this round`;
  if (unreadable.has(t.id)) {
    console.log(failed);
    return;
  }
  const how = `the last prep failed${
    status === null ? "" : ` with exit code ${status}`
  }`;
  const lines = said.map((l) => `\n       ${l}`).join("");
  const reason = (n: number) =>
    `no session came up in ${n} starts in a row: ${how}. Start it by hand to see all of it: ${byHand(
      t.id,
    )}${lines}`;
  noteFailedStart(t.id, Date.now(), `${how}${lines}`, reason);
  if (noneComesUp()) {
    console.log(failed);
    sayNoneComesUp();
    return;
  }
  const count = (failedStarts.get(t.id) ?? 0) + 1;
  if (count < MAX_FAILED_STARTS) {
    failedStarts.set(t.id, count);
    console.log(
      `${failed} (start ${count} of ${MAX_FAILED_STARTS} before it is parked)`,
    );
    return;
  }
  console.log(failed);
  parkUnstarted(t, reason(count));
}

/**
 * Parked without the question `park` asks: there is no land to try again or to
 * force. Nor a line in the effort record, which is about work that was done.
 */
function parkUnstarted(
  t: Ticket,
  reason: string,
  kind: "start" | "unfinished" | "crash" = "start",
): void {
  failedStarts.delete(t.id);
  parked.set(t.id, {
    reason,
    kind,
    head: branchHead(t.id) ?? "",
    base: mergeBase(t.id) ?? "",
    autoRetries: 0,
  });
  console.log(`\n  ✗ ${ref(t.id)} is not started again — ${reason}`);
  if (hasWorktree(t.id)) {
    console.log(`     worktree: ${worktreeFor(t.id)}`);
  }
  console.log(`     parked — ${waysOut(t.id, kind, 0)}`);
}

// ─── review ───────────────────────────────────────────────────────────────
/**
 * Two-axis review — Standards and Spec — of a diff, run through `claude -p`.
 *
 * WHY THIS EXISTS
 * ---------------
 * `gatesPass` answers "does it build, lint and test". Nothing in this pipeline
 * ever answered "is it the thing the ticket asked for". Under `--auto` that
 * gap is the whole exposure: the ADR's safety argument rests on a human
 * running slice-done.sh having looked at the work, and --auto is the
 * documented opt-out of exactly that. So review is MANDATORY under --auto and
 * opt-in (--review) otherwise, where a human already said done.
 *
 * The diff is computed here and pasted into the prompt rather than letting the
 * reviewer run git itself. That means `claude -p` needs no tools, no
 * permission grants and no MCP — text in, text out. It is deterministic, it
 * cannot wander the repo, and it is the reason this module ports to another
 * project unchanged.
 *
 * Two calls, not one: the axes are kept in separate contexts on purpose (a
 * spec failure and a style nit must not be reranked against each other), which
 * is the same reason the code-review skill spawns two sub-agents.
 *
 * FAILS CLOSED, like db-lock-check.sh: an unparseable or errored Spec review
 * blocks the land rather than waving it through. A false block costs one human
 * glance; a false pass under --auto puts unreviewed code on master.
 */

/**
 * How long one review may take, not counting time the Mac slept.
 *
 * slice-par.ts does the counting, because no timer here can. Measured on macOS
 * 27.2 with bun 1.3.5 on 2026-12-26, without putting the Mac to sleep: a library
 * loaded into bun (DYLD_INSERT_LIBRARIES) moved one system clock at a time 60 s
 * ahead, one second into a five-second wait.
 *  - `setTimeout` follows CLOCK_MONOTONIC_RAW_APPROX. With that one ahead it
 *    fired at once, and with the others on time. That clock goes on during sleep
 *    (it read 37 h more than CLOCK_UPTIME_RAW, which does not), so a limit
 *    that ran out during a sleep ends the review at the wake.
 *  - `performance.now()` followed none of the clocks that go on during sleep.
 *    `Date.now()` follows the wall clock, so a gap shows there only.
 *  - `spawnSync`'s `timeout` followed none of them: it is one wait in the
 *    kernel (`kevent64`), and what that does during a real sleep was not seen.
 *    So the blocking call has no limit of its own.
 */
const REVIEW_TIMEOUT_MS =
  Number(process.env.SLICE_REVIEW_TIMEOUT_SECONDS ?? 600) * 1000;
const DIFF_BUDGET = 120_000;
const REVIEW_DIR = join(repoRoot, ".slice-reviews");

const SMELLS = `Mysterious Name · Duplicated Code · Feature Envy · Data Clumps · Primitive Obsession · Repeated Switches · Shotgun Surgery · Divergent Change · Speculative Generality · Message Chains · Middle Man · Refused Bequest`;

/**
 * The ticket is the spec, its comments with it (`ticketText`), which is what
 * the session was given. Fetched on demand rather than carried on Ticket: only
 * the review needs it, and loadTickets already makes two tracker calls per
 * ticket without it.
 */
function ticketBody(n: TicketId): string {
  try {
    return ticketText(tracker, n);
  } catch {
    return "(ticket body unavailable)";
  }
}

/**
 * What a parent spec may take of the spec review's prompt. It was 20 000, and
 * consumer-a's parent specs outgrew it: one of 22 912 characters lost its
 * closing section, and the reviewer said so inside a PASS. Half the diff's
 * budget, and when that is not enough either, the note says where the whole
 * text is.
 */
const PARENT_BUDGET = 60_000;

/**
 * The ticket this one hangs under, or null.
 *
 * The ticket's own `## Parent` section first. A tracker has no child-to-parent
 * call, only `children(id)`, so a parent recorded solely in the tracker's own
 * hierarchy is known only when this run's plan already found it as an epic.
 * Otherwise there is no parent as far as the review can tell.
 */
function parentOf(id: TicketId): TicketId | null {
  let named: TicketId | null = null;
  try {
    named = parentFromBody(tracker.body(id), tracker);
  } catch {
    // An unreadable body names nothing; the spec itself says so already.
  }
  if (named && named !== id) return named;
  return (
    [...epics, ...namedEpics].find((e) => e.children.includes(id))?.id ?? null
  );
}

/**
 * The parent spec for the review's prompt: its title and body, cut to a
 * budget of its own. `text` is null with no parent, and with one the tracker
 * cannot read. A `note` says what the review could not see, for the report
 * and the run log, because a review that could not see the parent is a
 * weaker review.
 *
 * A cut parent points at `.slice-parent.md` when the worktree has one: the
 * reviewer runs in the worktree and can read a file there, where a `gh` call
 * needs an approval nobody is there to give. Only a cut with no file to point
 * at is a note.
 */
function parentSpec(id: TicketId): { text: string | null; note?: string } {
  const parent = parentOf(id);
  if (!parent) return { text: null };
  let full: string;
  try {
    const title = tracker.get(parent).title;
    const body = tracker.body(parent) || "(no body)";
    full = `${ref(parent)} — ${title}\n\n${body}`;
  } catch {
    return {
      text: null,
      note: `(the parent spec ${ref(
        parent,
      )} could not be read — reviewed against the ticket alone)`,
    };
  }
  if (full.length <= PARENT_BUDGET) return { text: full };
  const cut = `${full.slice(
    0,
    PARENT_BUDGET,
  )}\n\n[parent spec truncated to ${PARENT_BUDGET} of ${full.length} chars`;
  if (existsSync(join(worktreeFor(id), ".slice-parent.md"))) {
    return {
      text: `${cut} — the whole text is in .slice-parent.md in your working directory; read it there]`,
    };
  }
  return {
    text: `${cut}]`,
    note: `(the parent spec ${ref(parent)} was cut to ${PARENT_BUDGET} of ${
      full.length
    } chars, and the worktree has no .slice-parent.md — reviewed against the first part)`,
  };
}

/**
 * The paragraph both reviews get about what ran before them, and that they
 * run nothing. Without it the spec review on consumer-a tried to run the test
 * suite, was refused, and reported "the test results are unconfirmed" on a
 * slice whose gates had passed minutes before. The review always comes after
 * the gates (`tryLand`), so this is true whenever it is said.
 *
 * `gates` is what `gatesPass` recorded for the slice. A gate scoped by `when`
 * to paths the diff does not touch did not run, and is named as skipped: a
 * review told it passed would take a native build as checked when nothing
 * built it. Without a record every configured gate is named, as before.
 */
function alreadyRan(gates?: GateRun): string {
  const ran = gates?.ran ?? config.gates.map((g) => g.name);
  const skipped = gates?.skipped ?? [];
  const names = ran.map((g) => `\`${g}\``).join(", ");
  const notRun = skipped.length
    ? ` Not run, because the diff touches none of the paths they judge: ${skipped
        .map((g) => `\`${g.name}\` (${(g.when ?? []).join(", ")})`)
        .join(", ")}.`
    : "";
  return `${
    names
      ? `The gates (${names}) ran on this exact diff, rebased onto ${baseBranch}, and passed.`
      : skipped.length
        ? "No gate ran on this diff."
        : "This repository configures no gates, so nothing ran on this diff before you."
  }${notRun} Do not run tests, builds, git or gh: you will not be allowed to, and you don't need to. You can read the files in your working directory, which is the slice's worktree.`;
}

/** `git diff` for a range, capped so an enormous branch can't blow the prompt. */
function diffFor(range: string, cwd: string): string {
  const stat = run(["git", "diff", "--stat", range], {
    cwd,
    allowFail: true,
  }).out;
  const full = run(["git", "diff", range], { cwd, allowFail: true }).out;
  if (full.length <= DIFF_BUDGET) return full || "(empty diff)";
  return `${stat}\n\n[diff truncated to ${DIFF_BUDGET} of ${
    full.length
  } chars — the stat above is complete]\n\n${full.slice(0, DIFF_BUDGET)}`;
}

/**
 * A prompt with every NUL written as the two characters `\0`, which is what a
 * person reading the source sees. A prompt goes to the agent as an argument,
 * and an argument cannot hold a NUL; on consumer-a a source file that used one
 * as a map-key separator put four into a diff, and the review's spawn threw.
 * Done once per agent call, because the diff, the ticket, the parent spec and
 * the landed diffs all feed the same prompt.
 */
const argSafe = (prompt: string): string => prompt.replaceAll("\0", "\\0");

/**
 * What one headless prompt gave back: its text, or null and why not.
 */
type AgentAnswer = { text: string | null; why?: string };

/**
 * One headless prompt to the configured agent.
 *
 * `text` is null when the agent HAS no headless mode as well as when the call
 * fails, and the callers that can treat both the same way do: skip the review,
 * say so, land on the gates alone. That is deliberate — the reviews are an
 * enhancement to landing, not a precondition for it, and an agent without `-p`
 * is a reason to review less, never a reason to refuse to land. `why` is for
 * saying which it was.
 */
function askAgent(what: string, prompt: string, cwd: string): AgentAnswer {
  return askAgents([{ what, prompt }], cwd)[0] as AgentAnswer;
}

const NO_HEADLESS: AgentAnswer = {
  text: null,
  why: "the agent has no headless mode",
};

function answerOf({ ok, out, status }: ParResult): AgentAnswer {
  if (ok && out.trim()) return { text: out.trim() };
  const said = out.trim().split("\n").pop() ?? "";
  return {
    text: null,
    why: ok
      ? "it exited 0 and printed nothing"
      : said || `it exited ${status ?? "on a signal"} and printed nothing`,
  };
}

const PAR_SCRIPT = fileURLToPath(new URL("./slice-par.ts", import.meta.url));

/**
 * One blocking call to a helper process (see slice-par.ts), so a land stays
 * synchronous. A string is why the helper itself failed.
 *
 * It gets no limit from here. The helper keeps each command's and always
 * answers, and a limit of this call's could end it after a sleep, with the
 * agents left running.
 */
function runTogether(commands: string[][], cwd: string): ParResult[] | string {
  if (commands.length === 0) return [];
  const gap = process.env.SLICE_SLEEP_GAP_SECONDS;
  const helper = run([process.execPath, PAR_SCRIPT], {
    cwd,
    allowFail: true,
    input: JSON.stringify({
      cwd,
      timeoutMs: REVIEW_TIMEOUT_MS,
      // Left to the helper otherwise: it looks at the clock far more often than
      // a round does, and can tell a shorter sleep.
      gapMs: gap === undefined ? undefined : Number(gap) * 1000,
      commands,
    }),
  });
  try {
    // One line, whatever bun said on stderr after it.
    return JSON.parse(helper.out.split("\n")[0] ?? "") as ParResult[];
  } catch {
    const said = helper.out.split("\n").pop() ?? "";
    return `the helper that runs them failed: ${said || "no output"}`;
  }
}

/**
 * Several headless prompts at once, each answered as `askAgent` answers one, in
 * the order asked. If the helper itself fails, every prompt it held failed, and
 * says so.
 *
 * One that gave no answer, and had the Mac asleep while it ran, is asked once
 * more: on consumer-a one slice was parked twice in a day because the lid was
 * shut during its spec review, which nobody had judged. Once only. A second
 * failure is the answer, whatever happened during it.
 */
function askAgents(
  asks: { what: string; prompt: string; readDirs?: string[] }[],
  cwd: string,
): AgentAnswer[] {
  const answers = asks.map(() => NO_HEADLESS);
  const calls = asks.flatMap((a, at) => {
    const argv = agent.review(argSafe(a.prompt), {
      readDirs: a.readDirs ?? [],
      ...atReviewEffort,
    });
    return argv ? [{ at, what: a.what, argv }] : [];
  });
  const ask = (now: typeof calls) => {
    const results = runTogether(
      now.map((c) => c.argv),
      cwd,
    );
    const cut: typeof calls = [];
    now.forEach((c, i) => {
      const result = typeof results === "string" ? null : results[i];
      const answer: AgentAnswer = result
        ? answerOf(result)
        : { text: null, why: String(results) };
      answers[c.at] = answer;
      if (answer.text !== null || !result?.stoppedMs) return;
      console.log(
        `  ⚠ the ${c.what} review gave no answer (${
          answer.why
        }), and this Mac was asleep, or this run was stopped, for about ${aboutLong(
          result.stoppedMs,
        )} while it ran`,
      );
      cut.push(c);
    });
    return cut;
  };
  const cut = ask(calls);
  if (cut.length > 0) {
    console.log(
      `  running it again, once: ${cut.map((c) => c.what).join(" + ")} …`,
    );
    ask(cut);
  }
  return answers;
}

/**
 * `body` into `.slice-reviews/<name>`, replacing it; or, given a `heading`,
 * added to it as the next `## Attempt k — <date> HH:MM`, newest last, under
 * that heading, written once. The appending is for the files one slice is
 * written to again and again, its review and its conflict resolution: the
 * attempt that explains why it was parked must survive the attempt after it,
 * and since a BLOCK is re-reviewed routinely, the passing review would
 * otherwise replace the one that says why.
 */
function saveReport(name: string, body: string, heading?: string): string {
  mkdirSync(REVIEW_DIR, { recursive: true });
  const path = join(REVIEW_DIR, name);
  if (heading === undefined) {
    writeFileSync(path, body);
    return path;
  }
  let before = "";
  try {
    before = readFileSync(path, "utf8");
  } catch {
    // The first attempt.
  }
  if (!before) before = `${heading}\n`;
  const k = (before.match(/^## Attempt \d+/gm) ?? []).length + 1;
  const at = stamp(Date.now());
  writeFileSync(
    path,
    `${before.trimEnd()}\n\n## Attempt ${k} — ${at}\n\n${body.trim()}\n`,
  );
  return path;
}

/** Standards axis. Always report-only — a smell is a judgement call. */
function standardsPrompt(
  scope: string,
  commits: string,
  diff: string,
  gates?: GateRun,
): string {
  return `${REVIEW_OPENING}: does it follow this repo's coding standards?

Read CLAUDE.md and any standards docs in the repo for the documented rules — a documented repo rule ALWAYS overrides the generic baseline below, and where the repo endorses something the baseline would flag, stay quiet.

Generic smell baseline (Fowler ch.3), each a labelled judgement call, never a hard violation:
${SMELLS}

Skip anything tooling already enforces. ${alreadyRan(gates)}

Report per file/hunk: documented-standard breaches (cite the rule) and baseline smells (name it, quote the hunk). Distinguish the two. Be concrete; no praise, no summary of what the code does. Under 400 words. If nothing is worth raising, say exactly: "No standards findings."

SCOPE: ${scope}

COMMITS:
${commits}

DIFF:
${diff}`;
}

/**
 * What the spec review is shown besides the ticket and the diff. Each part is
 * absent when there is nothing to show, and the prompt then reads as it did
 * before the part existed.
 */
type SpecContext = {
  /** The spec the ticket hangs under: see `parentSpec`. */
  parent?: string | null;
  /** What landed onto this slice's files while it was open: see `landedUnder`. */
  landed?: string | null;
  /** The slice's new tests, run against the base: see `testsOnBase`. */
  testsOnBase?: string | null;
  /** Which gates ran on the slice and which were skipped: see `alreadyRan`. */
  gates?: GateRun;
  /** The directories it may read besides the worktree: see `freshReadDirs`. */
  readDirs?: ReadDirs;
  /** The worktree has a `.slice-refs.md`: what the ticket names, with comments. */
  refs?: boolean;
};

/** Where the spec review may read, and what to say about how current each is. */
type ReadDirs = { dirs: string[]; notes: string[] };

/** One directory per process: another repo's dispatcher may read the same commit. */
const READ_EXPORTS = join(tmpdir(), `azelf-read-${process.pid}`);
/** The export in use for each repo. A newer head replaces it; reviews are serial. */
const readExports = new Map<string, string>();

/**
 * `reviewReadDirs`, as current as the origin behind each.
 *
 * A read dir is someone's checkout, and only that repo's own dispatcher moves it.
 * On consumer-b, Backend #190's review wrote `UNVERIFIED` for the frontend half
 * of its ticket: the frontend clone stood four days behind origin, and a screen
 * the ticket names was not in it. A read setting does not move a checkout, so
 * one behind is exported: `git archive | tar -x` needs no worktree registration
 * and leaves nothing to undo. Once per commit in a run, removed at its exit.
 *
 * A directory outside git, or with no origin, is what it is. One that cannot be
 * brought level is used as it is, and the prompt says it may be behind. A review
 * never fails on this, for the reason it never fails on an agent without `-p`.
 */
function freshReadDirs(): ReadDirs {
  const read: ReadDirs = { dirs: [], notes: [] };
  for (const dir of reviewReadDirs) {
    const fresh = freshReadDir(dir);
    read.dirs.push(fresh.dir);
    if (fresh.note) read.notes.push(fresh.note);
  }
  return read;
}

function freshReadDir(dir: string): { dir: string; note?: string } {
  const git = (...args: string[]) =>
    run(["git", ...args], { cwd: dir, allowFail: true, timeoutMs: 60_000 });
  const root = git("rev-parse", "--show-toplevel");
  if (!root.ok || !git("remote", "get-url", "origin").ok) return { dir };
  const behind = (why: string) => ({
    dir,
    note: `${dir} may be behind origin (${why}): what you do not find there may simply not have reached this checkout.`,
  });
  if (!git("fetch", "-q", "origin").ok) return behind("the fetch failed");
  const head = git("rev-parse", "--verify", "-q", "origin/HEAD^{commit}");
  if (!head.ok) return behind("this clone has no origin/HEAD");
  const sha = head.out.trim();
  const short = sha.slice(0, 12);
  if (git("merge-base", "--is-ancestor", sha, "HEAD").ok) {
    return { dir, note: `${dir} has origin's head (${short}).` };
  }

  // The whole repo, so two read dirs in one repo share an export.
  const top = root.out.trim();
  const target = join(READ_EXPORTS, `${basename(top)}-${short}`);
  if (!existsSync(target)) {
    if (readExports.size === 0) {
      process.once("exit", () =>
        rmSync(READ_EXPORTS, { recursive: true, force: true }),
      );
    }
    const before = readExports.get(top);
    if (before) rmSync(before, { recursive: true, force: true });
    readExports.set(top, target);
    mkdirSync(target, { recursive: true });
    const exported = run(
      [
        "bash",
        "-c",
        'set -o pipefail; git -C "$0" archive "$1" | tar -x -C "$2"',
        top,
        sha,
        target,
      ],
      { allowFail: true, timeoutMs: 120_000 },
    );
    if (!exported.ok) {
      rmSync(target, { recursive: true, force: true });
      return behind("its export failed");
    }
  }
  const exportedDir = join(
    target,
    git("rev-parse", "--show-prefix").out.trim(),
  );
  if (!existsSync(exportedDir)) return behind("origin's head does not have it");
  return {
    dir: exportedDir,
    note: `${exportedDir} is origin's head (${short}) of ${dir}, whose checkout is behind it: read this one.`,
  };
}

/**
 * What the spec review decided, and what it says it could not check.
 * `verdict` is null when it gave none, which `block` reads as BLOCK.
 */
type SpecReview = {
  report: string;
  block: boolean;
  verdict: "PASS" | "BLOCK" | null;
  unverified: string[];
  /** Why the review gave no answer at all, when it gave none. */
  failed?: string;
};

/**
 * The reviewer's `UNVERIFIED:` lines, in order. Markdown emphasis and a list
 * dash around the word are tolerated, as for `IRRECONCILABLE:`; a line with
 * nothing after the colon says nothing and is dropped.
 */
const unverifiedLines = (out: string): string[] =>
  [...out.matchAll(/^[ \t>*_-]*UNVERIFIED:[*_]*[ \t]*(.*)$/gm)]
    .map((m) => (m[1] ?? "").replace(/[*\s]+$/, ""))
    .filter(Boolean);

/**
 * Spec axis. Returns a verdict, because this is the one that can block:
 * "does the diff do what the ticket asked, and only that".
 *
 * And what the reviewer could not check, as `UNVERIFIED:` lines. On
 * consumer-a a PASS said, in its prose, that the tests were unconfirmed and
 * the parent spec had been cut off; nothing in the run log showed it, so a
 * PASS with holes read like any other. The lines never change the verdict.
 */
function specPrompt(
  spec: string,
  scope: string,
  commits: string,
  diff: string,
  context: SpecContext = {},
): string {
  return `${REVIEW_OPENING}: does it faithfully implement the spec below?

Report only:
 (a) requirements the spec asked for that are MISSING or partial;
 (b) behaviour in the diff that was NOT asked for (scope creep);
 (c) requirements that look implemented but where the implementation looks WRONG.${
   context.landed
     ? `
 (d) something the landed work below set up for this slice to join, extend or respect, that this diff does not — a shared guard, a registry, an invariant stated in a comment.`
     : ""
 }
Quote the spec line for each finding${
    context.landed ? ", or for (d) the landed line" : ""
  }. Do not comment on style, naming or structure — a separate axis covers that. Under 400 words.

Before the verdict, put each thing you could not check on a line of its own:
UNVERIFIED: <what you could not check, and why>
Leave these out when you checked everything. Something you could not check is not, by itself, a reason to BLOCK.

Then, as the FINAL line and nothing after it, print exactly one of:
VERDICT: PASS
VERDICT: BLOCK

BLOCK only for (a)${
    context.landed ? ", (c) or (d)" : " or (c)"
  } — something asked for is missing or looks wrong${
    context.landed ? ", or a contract the landed work set up is not kept" : ""
  }. Scope creep alone is a finding, not a block. If the spec is too vague to judge against, PASS and say so.${
    context.parent
      ? `

The SPEC is what this slice must do. The PARENT SPEC is the larger spec it is one slice of: it says why, and it decides wherever the two disagree. Where the diff follows the parent against the ticket's wording, report that as "ticket and parent disagree" — it is not (a) and not (c), and never a reason to BLOCK. A requirement only the parent states belongs to another slice: it is not missing from this one.`
      : ""
  }

${alreadyRan(context.gates)}${
  context.readDirs?.dirs.length
    ? `

You may also read these directories outside the worktree, where this repo's tickets place facts the repo does not hold (another repo's fields, a spec folder): ${context.readDirs.dirs.join(
        ", ",
      )}. What you find there counts as checked.${context.readDirs.notes
        .map((n) => `\n${n}`)
        .join("")}`
    : ""
}${
  context.refs
    ? `

The tickets and comments this ticket names are in .slice-refs.md in the worktree: read what the spec points to before you call something missing. A requirement only they state is not this slice's.`
    : ""
}

SPEC:
${spec}
${context.parent ? `\nPARENT SPEC:\n${context.parent}\n` : ""}
SCOPE: ${scope}

COMMITS:
${commits}

DIFF:
${diff}${
  context.testsOnBase
    ? `

NEW TESTS AGAINST THE BASE:
${context.testsOnBase}

How to read that: a spec that asks for a failing test first is met when these tests FAIL on the base for the reason the spec describes. An import error for a file this slice adds counts — the code under test is not there yet. A broken environment (a missing dependency, a runner that did not start) does not count either way. Tests that PASS on the base do not show what a failing-test-first spec asked them to show: report that under (a). If you cannot tell which of these it is, say so, and do not BLOCK on this alone.`
    : ""
}${
  context.landed
    ? `

LANDED WHILE THIS SLICE WAS OPEN:
Other slices of the same plan landed on files this diff also changes, after this slice was started. Its author did not see them. The DIFF above is already rebased onto them, so they applied cleanly; (d) is about what a clean rebase does not check.

${context.landed}`
    : ""
}`;
}

/** What the spec review's answer decides: see `SpecReview`. */
function specReview(answer: AgentAnswer): SpecReview {
  const out = answer.text;
  if (!out) {
    const failed = answer.why ?? "it gave no answer";
    return {
      report: `(spec review did not return — ${failed} — treating as BLOCK; see the fail-closed note above)`,
      block: true,
      verdict: null,
      unverified: [],
      failed,
    };
  }
  const unverified = unverifiedLines(out);
  const verdict = out.match(/^VERDICT:\s*(PASS|BLOCK)\s*$/m)?.[1];
  if (verdict !== "PASS" && verdict !== "BLOCK") {
    return {
      report: `${out}\n\n(no parseable VERDICT line — treating as BLOCK)`,
      block: true,
      verdict: null,
      unverified,
    };
  }
  return { report: out, block: verdict === "BLOCK", verdict, unverified };
}

/** What the landed diffs may take of the spec review's prompt. */
const LANDED_BUDGET = 30_000;

/** The files both lists name, minus what the overlap report ignores. */
const sharedFiles = (a: string[], b: string[]): string[] => {
  const other = new Set(b);
  return [...new Set(a)]
    .filter((f) => other.has(f) && !overlapIgnored(f))
    .sort();
};

/** `git log --oneline` over what one slice put on the base branch. */
const landedSubjects = (r: { from: string; to: string }): string =>
  run(["git", "log", "--oneline", `${r.from}..${r.to}`], {
    allowFail: true,
  }).out.trim();

/**
 * The spec review's `LANDED WHILE THIS SLICE WAS OPEN` section, or null.
 *
 * A contract between two siblings is the thing no per-slice review could see:
 * on consumer-a one slice landed a guard whose comment said its sibling joins
 * it, the sibling was in flight on the older base and never did, and the
 * overlap warning, the resolver and the plan review all noticed after it was
 * on the base branch. So a slice that lands onto files a sibling changed
 * under it is shown that sibling: its commit subjects, and its diff limited
 * to the files both touched.
 *
 * Called after the rebase, so `changedFiles` is what this slice itself
 * changes. Per-file diffs are added smallest first, so one large file does
 * not crowd out the rest; what does not fit is named.
 */
function landedUnder(id: TicketId): string | null {
  const mine = changedFiles(id);
  const parts: string[] = [];
  const diffs: { file: string; text: string }[] = [];
  for (const other of landedWhileOpen.get(id) ?? []) {
    const range = landedRanges.get(other);
    const files = sharedFiles(landedFiles.get(other) ?? [], mine);
    if (!range || files.length === 0) continue;
    const title = tickets.find((t) => t.id === other)?.title ?? "";
    parts.push(
      `${ref(other)} — ${title}\nfiles this diff also changes: ${files.join(
        "  ",
      )}\ncommits:\n${landedSubjects(range)}`,
    );
    for (const file of files) {
      const text = run(["git", "diff", range.from, range.to, "--", file], {
        allowFail: true,
      }).out;
      if (text.trim()) diffs.push({ file: `${ref(other)} ${file}`, text });
    }
  }
  if (parts.length === 0) return null;

  diffs.sort((a, b) => a.text.length - b.text.length);
  let left = LANDED_BUDGET;
  const shown: string[] = [];
  const cut: string[] = [];
  for (const d of diffs) {
    if (d.text.length <= left) {
      left -= d.text.length;
      shown.push(d.text.trimEnd());
    } else {
      cut.push(`${d.file} (${d.text.length} chars)`);
    }
  }
  return `${parts.join(
    "\n\n",
  )}\n\nWHAT THEY CHANGED IN THOSE FILES:\n${shown.join("\n")}${
    cut.length
      ? `\n\n[not shown, over the ${LANDED_BUDGET}-char budget: ${cut.join(
          ", ",
        )}]`
      : ""
  }`;
}

/** How long the slice's tests may run against the base. */
const TEST_ON_BASE_TIMEOUT_MS =
  Number(process.env.SLICE_TEST_ON_BASE_TIMEOUT_SECONDS ?? 600) * 1000;

/** Output lines of that run the reviewer is shown. */
const TEST_ON_BASE_TAIL = 40;

/** What counts as a test file when `testOnBase.files` is left out. */
const isTestFile = ignores(
  config.testOnBase?.files ?? [
    "**/*.test.*",
    "*.test.*",
    "**/*.spec.*",
    "*.spec.*",
  ],
);

/**
 * A slice that changes one of these has dependencies the base does not, and
 * its tests against the base's install say nothing about the tests.
 */
const MANIFESTS = new Set([
  "package.json",
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "pyproject.toml",
  "requirements.txt",
  "uv.lock",
  "poetry.lock",
  "Gemfile",
  "Gemfile.lock",
]);

/** The throwaway worktree for one slice's run, beside the slice's own. */
const baseTestDir = (id: TicketId) => `${worktreeFor(id)}-base-test`;

/** Remove a throwaway checkout, whatever state it was left in. */
function removeThrowaway(dir: string): void {
  if (!existsSync(dir)) return;
  run(["git", "worktree", "remove", "--force", dir], { allowFail: true });
  // A directory git no longer knows as a worktree, or could not remove.
  rmSync(dir, { recursive: true, force: true });
  run(["git", "worktree", "prune"], { allowFail: true });
}

/**
 * A detached checkout of `sha` at `dir`, with what prep gives a worktree:
 * the `provisionCopy` files, and dependencies — either the slice's own
 * `node_modules` by reference (`link`, for `testOnBase`, which only runs a
 * few test files), or an install of their own (`install`, for `on-base`,
 * where the run is the point and the base's dependencies are the base's). That
 * is the prep's step without its way back to bun's plain install: no slice has
 * changed anything here, and a base whose lockfile does not match its
 * package.json is said, not repaired in a checkout nobody keeps.
 * Whatever was at `dir` is removed first: a crashed run's leftover.
 *
 * Null when it is ready, else why it is not. The caller removes it, in a
 * `finally`, with `removeThrowaway`.
 */
function throwawayCheckout(
  dir: string,
  sha: string,
  deps: { link: string } | "install",
): string | null {
  removeThrowaway(dir);
  const made = run(["git", "worktree", "add", "--detach", dir, sha], {
    allowFail: true,
  });
  if (!made.ok) {
    return `the throwaway worktree could not be made: ${
      made.out.split("\n").pop() ?? ""
    }`;
  }
  for (const f of config.provisionCopy) {
    const from = join(repoRoot, f);
    const to = join(dir, f);
    if (existsSync(from) && !existsSync(to)) {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    }
  }
  if (deps === "install") {
    const install = installFor(config.install, dir, "prep");
    if (install.argv.length === 0) return null;
    const name = installName(install.argv);
    console.log(`  installing: ${name} (${install.why})`);
    const r = installOnce(dir, install.argv, { inherit: true });
    if (r.ok) return null;
    return r.status === INSTALL_TIMED_OUT
      ? `the install was stopped there (${name}): still running after ${minutesText(
          installTimeoutMinutes,
        )} (installTimeoutMinutes)`
      : `the install failed there (${name}, exit ${r.status ?? "on a signal"})`;
  }
  if (existsSync(join(deps.link, "node_modules"))) {
    symlinkSync(join(deps.link, "node_modules"), join(dir, "node_modules"));
  }
  return null;
}

/**
 * Run the test files this slice adds or changes against the base branch as it
 * was before the slice, for the spec review to read. See `testOnBase` in
 * slice-config-types.ts for why, and for why the answer is evidence and not a
 * gate.
 *
 * Null when the feature is off or the slice touches no test file: nothing is
 * said. Otherwise `line` is the run log's, and `section` the prompt's, absent
 * when the run was skipped.
 *
 * Called after the rebase and the gates, so the merge base is the commit the
 * slice now sits on, and the test files are the ones that will land.
 */
function testsOnBase(id: TicketId): { line: string; section?: string } | null {
  const conf = config.testOnBase;
  if (!conf) return null;
  const onto = mergeBase(id);
  if (!onto) return null;
  // Added, modified or renamed-to: a deleted test file has nothing to run.
  const tests = run(
    [
      "git",
      "diff",
      "--name-only",
      "--diff-filter=AMR",
      `${onto}..${branchFor(id)}`,
    ],
    { allowFail: true },
  )
    .out.split("\n")
    .map((l) => l.trim())
    .filter((f) => f && isTestFile(f));
  if (tests.length === 0) return null;

  const manifest = changedFiles(id).find((f) =>
    MANIFESTS.has(f.split("/").pop() ?? ""),
  );
  if (manifest) {
    return {
      line: `skipped — the slice changes ${manifest}, so the base's dependencies are not the slice's`,
    };
  }

  const dir = baseTestDir(id);
  try {
    // What prep gives a worktree, without the install: the slice's own
    // node_modules by reference, and the gitignored files the config names.
    const unmade = throwawayCheckout(dir, onto, { link: worktreeFor(id) });
    if (unmade) return { line: `skipped — ${unmade}` };
    const got = run(["git", "checkout", branchFor(id), "--", ...tests], {
      cwd: dir,
      allowFail: true,
    });
    if (!got.ok) {
      return {
        line: "skipped — the slice's test files could not be checked out onto the base",
      };
    }

    const argv = conf.command(tests);
    const proc = spawnSync(argv[0] as string, argv.slice(1), {
      cwd: dir,
      stdio: "pipe",
      encoding: "utf8",
      timeout: TEST_ON_BASE_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (proc.error) {
      const timedOut =
        (proc.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
      return {
        line: timedOut
          ? `skipped — the command did not finish in ${Math.round(
              TEST_ON_BASE_TIMEOUT_MS / 1000,
            )}s`
          : `skipped — the command could not be run: ${proc.error.message}`,
      };
    }
    const failed = proc.status !== 0;
    const tail = `${proc.stdout ?? ""}${proc.stderr ?? ""}`
      .trimEnd()
      .split("\n")
      .slice(-TEST_ON_BASE_TAIL)
      .join("\n");
    return {
      line: failed ? "fail (expected for a fix)" : "pass",
      section: `The test files this slice adds or changes were run against the base branch as it was before this slice (${onto.slice(
        0,
        12,
      )}), in a throwaway checkout holding the base's code and only these files from the slice:
${tests.join("  ")}
command: ${argv.join(" ")}
result: ${
        failed
          ? `exited ${
              proc.status ?? "on a signal"
            } — the tests FAIL on the base`
          : "exited 0 — the tests PASS on the base"
      }
last ${TEST_ON_BASE_TAIL} lines of output:
${tail || "(no output)"}`,
    };
  } catch (e) {
    return {
      line: `skipped — ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    removeThrowaway(dir);
  }
}

/**
 * How a session calls one of azelf's scripts from its worktree: through the
 * shim, or by the package's path where `azelf init` has not run since the
 * script was added.
 */
const sessionScript = (wt: string, name: string): string =>
  existsSync(join(wt, "scripts", name))
    ? `./scripts/${name}`
    : join(ownRoot, "scripts", name);

/** Left in an open slice's worktree when a sibling lands on its files. */
const LANDED_NOTE = ".slice-landed.md";

/**
 * Tell the open slices that `landed` just changed files they have changed
 * too: a note in each one's worktree, appended per land, which its session
 * may or may not read. The review at its own land is what checks; this is the
 * cheap chance to get it right before then. Written whether or not review is
 * on.
 *
 * Each entry also says whether this slice's rebase onto the base now
 * conflicts, as `git merge-tree` answers it for the overlap report. On
 * consumer-b a note named the shared files and said nothing of the conflict
 * already waiting in one of them; the session found it with its own
 * merge-tree. Committed work only: what is uncommitted in the worktree is not
 * in the branch git is asked about. A git that cannot answer adds nothing.
 *
 * Only where git ignores the file (the pattern is in init's exclude block):
 * elsewhere it would be an untracked change, and a slice with one is not
 * clean and does not land.
 */
function noteLanded(landed: Ticket, files: string[]): void {
  const range = landedRanges.get(landed.id);
  if (!range) return;
  for (const t of tickets) {
    if (!t.open || t.id === landed.id || !hasWorktree(t.id)) continue;
    const shared = sharedFiles(files, changedFiles(t.id));
    if (shared.length === 0) continue;
    const wt = worktreeFor(t.id);
    const { ok: ignored } = run(["git", "check-ignore", "-q", LANDED_NOTE], {
      cwd: wt,
      allowFail: true,
    });
    if (!ignored) continue;
    // What git says of the rebase this slice faces at its land, asked now:
    // the session can do it itself, knowing its own change, before it builds
    // more on top of the conflict.
    const head = branchHead(t.id);
    const conflicts = head
      ? conflictBetween(
          { ref: baseBranch, head: range.to },
          { ref: branchFor(t.id), head },
        )
      : null;
    const at = head?.slice(0, 12);
    let rebase = "";
    if (conflicts && conflicts.length > 0) {
      rebase = `\n### Rebasing now conflicts\n\nA rebase of this branch onto ${baseBranch} conflicts in:\n${conflicts
        .map((f) => `- ${f}`)
        .join(
          "\n",
        )}\n\nRebase onto ${baseBranch} in this worktree now, before anything else: resolve, and commit. Then run \`${sessionScript(
        wt,
        "slice-refresh.sh",
      )}\`, which installs and regenerates what the base brought, commit what it changed, and run the gates again. Whatever you build on top of the conflict meets it again at the land. (Checked at ${at}, committed work only.)\n`;
    } else if (conflicts) {
      rebase = `\nA rebase onto ${baseBranch} goes through cleanly (checked at ${at}, committed work only).\n`;
    }
    // A baseline measured before this land is on a base the land no longer
    // compares against.
    let baseline = "";
    try {
      const was = /^base: ([0-9a-f]+)/m.exec(
        readFileSync(join(wt, BASELINE), "utf8"),
      )?.[1];
      if (was) {
        baseline = `\nYour ${BASELINE} is on ${was.slice(
          0,
          12,
        )}; the base has moved since. Run it again after a rebase if the land's baseline is the one you need.\n`;
      }
    } catch {
      // No baseline taken in this worktree.
    }
    const path = join(wt, LANDED_NOTE);
    let before = "";
    try {
      before = readFileSync(path, "utf8");
    } catch {
      // The first land under this slice.
    }
    writeFileSync(
      path,
      `${
        before ||
        `# Landed under this slice\n\nOther slices of this plan landed on files this one has changed. Your branch does not have them until it is rebased at land. Before you finish, read what they changed: if one set up something this slice should join, extend or respect (a shared guard, a registry, an invariant stated in a comment), do that. The review at land checks for it.\n`
      }\n## ${ref(landed.id)} — ${
        landed.title
      }\n\nFiles you both changed:\n${shared
        .map((f) => `- ${f}`)
        .join("\n")}\n\nCommits:\n\n${landedSubjects(range)
        .split("\n")
        .map((l) => `    ${l}`)
        .join("\n")}\n\nWhat it changed there: \`git diff ${range.from.slice(
        0,
        12,
      )} ${range.to.slice(0, 12)} -- ${shared.join(
        " ",
      )}\`\n${rebase}${baseline}`,
    );
    console.log(
      `  noted in ${ref(t.id)}'s worktree: ${LANDED_NOTE}${
        conflicts && conflicts.length > 0
          ? ` (rebase conflicts in ${conflicts.join(", ")})`
          : ""
      }`,
    );
  }
}

/**
 * Review one finished slice, just before it lands. Returns why the land is
 * refused, as the park reason, or null when it may land.
 */
function reviewSlice(t: Ticket): string | null {
  if (!reviewEnabled) return null;

  const wt = worktreeFor(t.id);
  const range = `${baseBranch}...${branchFor(t.id)}`;
  const commits = run(
    ["git", "log", "--oneline", `${baseBranch}..${branchFor(t.id)}`],
    {
      cwd: wt,
      allowFail: true,
    },
  ).out;
  const diff = diffFor(range, wt);
  const scope = `ticket ${ref(t.id)} — ${t.title}`;

  const onBase = testsOnBase(t.id);
  if (onBase) console.log(`  new tests on base: ${onBase.line}`);

  const readDirs = freshReadDirs();
  for (const note of readDirs.notes) console.log(`  read dir: ${note}`);

  console.log(`  reviewing ${ref(t.id)} (spec + standards) …`);
  const parent = parentSpec(t.id);
  // Together, through one blocking call: each takes over a minute, and neither
  // reads the other's answer. Both have always run whatever the spec said.
  const [specAnswer, standardsAnswer] = askAgents(
    [
      {
        what: "spec",
        prompt: specPrompt(
          `${ref(t.id)} — ${t.title}\n\n${ticketBody(t.id)}`,
          scope,
          commits,
          diff,
          {
            parent: parent.text,
            landed: landedUnder(t.id),
            testsOnBase: onBase?.section,
            gates: gateRuns.get(t.id),
            readDirs,
            refs: existsSync(join(wt, ".slice-refs.md")),
          },
        ),
        readDirs: readDirs.dirs,
      },
      {
        what: "standards",
        prompt: standardsPrompt(scope, commits, diff, gateRuns.get(t.id)),
      },
    ],
    wt,
  ) as [AgentAnswer, AgentAnswer];
  const spec = specReview(specAnswer);
  if (parent.note) spec.report = `${parent.note}\n\n${spec.report}`;
  if (onBase && !onBase.section) {
    spec.report = `(new tests on base: ${onBase.line})\n\n${spec.report}`;
  }
  const standards =
    standardsAnswer.text ?? "(standards review did not return — skipped)";

  const heading = `# Review — ${ref(t.id)} ${t.title}`;
  const body = `### Spec\n\n${spec.report}\n\n### Standards\n\n${standards}\n`;
  const path = saveReport(`ticket-${t.id}.md`, body, heading);

  console.log(`\n${heading}\n\n${body}`);
  console.log(`  report saved: ${path}`);

  // One line to find whatever the prose above said: the verdict, and what the
  // review could not check — its own UNVERIFIED lines, and a parent spec it
  // could not read or got only in part.
  const unchecked = [
    ...(parent.note ? [parent.note.replace(/^\(|\)$/g, "")] : []),
    ...spec.unverified,
  ];
  console.log(
    `  spec review: ${
      spec.failed
        ? `did not run — ${spec.failed}`
        : spec.verdict ?? "no verdict — read as BLOCK"
    }${
      unchecked.length
        ? ` — ${unchecked.length} thing${
            unchecked.length === 1 ? "" : "s"
          } it could not check:`
        : ""
    }`,
  );
  for (const u of unchecked) console.log(`    - ${u}`);

  // A review that never ran is not a BLOCK, and saying it was sends someone
  // to read a verdict that does not exist.
  const refusal = spec.failed
    ? `the spec review could not run — ${spec.failed}`
    : "the spec review says BLOCK";
  if (spec.block && (reviewBlocks || resolvedByAgent.has(t.id))) {
    console.log(
      `  ✗ ${ref(t.id)} not landed — ${
        spec.failed
          ? `${refusal}. Retry it once the reviewer can run (azelf retry ${t.id})`
          : `spec review says BLOCK. Send it back to a session with the finding (azelf relaunch ${t.id}), fix it in the worktree, correct the ticket if the spec is wrong`
      }, or land it without the review: ./scripts/slice-land.sh ${t.id}.`,
    );
    // The path is printed above too, as `report saved:`, but the review's text
    // comes between, and a log cut short at the ✗ line lost it.
    console.log(`     review: ${path}`);
    return refusal;
  }
  if (spec.block) {
    console.log(
      `  ! ${ref(t.id)} ${
        spec.failed
          ? `spec review did not run (${spec.failed})`
          : "spec review says BLOCK"
      }, but review is advisory here (a human ran slice-done.sh) — landing anyway.`,
    );
  }
  return null;
}

/**
 * Plan-level review, once the graph is empty.
 *
 * Every per-slice review sees only its own diff in its own worktree, so the
 * one thing none of them can see is the seam BETWEEN slices — the duplication,
 * the half-migrated call site, the abstraction two slices each invented
 * differently. This is the only pass that reads the plan as one change.
 * Advisory by definition: everything already landed.
 *
 * So it cannot block, and what it can do is not be missed. It returns its
 * count, and the run ends on a line that names it and exits 2 when there is
 * anything to read: on consumer-a three unwatched waves ended "plan complete",
 * exit 0, with eight findings between them in a file nobody was pointed at.
 * Null when no review ran.
 */
type PlanReview = {
  /** How many findings it reported, or null when it gave no count at all. */
  findings: number | null;
  path: string;
};

function reviewPlan(tickets: Ticket[], base: string): PlanReview | null {
  if (!reviewEnabled) return null;
  // The seam between slices needs two slices. With one, its own review read
  // everything this would; on consumer-a the agent said as much ("Cross-slice
  // problems need at least two slices … FINDINGS: 0") after a full call.
  if (landedRanges.size < 2) {
    const [only] = landedRanges.keys();
    if (only !== undefined) {
      console.log(
        `\nplan review: skipped — one slice landed in this run (${ref(
          only,
        )}), and its own review covered it.`,
      );
    }
    return null;
  }
  const range = `${base}...${baseBranch}`;
  const diff = diffFor(range, repoRoot);
  if (diff === "(empty diff)") return null;

  const commits = run(["git", "log", "--oneline", `${base}..${baseBranch}`], {
    allowFail: true,
  }).out;
  const scope = `the whole plan: ${tickets
    .map((t) => `${ref(t.id)}`)
    .join(", ")} (${base.slice(0, 7)}..${baseBranch})`;
  const spec = tickets
    .map((t) => `${ref(t.id)} — ${t.title}\n${ticketBody(t.id)}`)
    .join("\n\n---\n\n");

  console.log("\n── plan-level review (the seam between slices) ────────");
  const { text: answer } = askAgent(
    "plan",
    `Several tickets were implemented independently, each in its own worktree, each reviewed and gate-checked ALONE. They have all landed on ${baseBranch}. Your job is the one thing none of those per-slice reviews could see: how the slices fit together.

Report ONLY cross-cutting findings — things invisible when reading any single slice's diff on its own:
 - the same concept implemented two different ways by two slices;
 - duplication introduced across slices (each reasonable alone);
 - a call site half-migrated: slice A changed a shape, slice B still uses the old one;
 - a rival abstraction — two slices each inventing their own helper for one job;
 - dead or orphaned code left behind by a later slice superseding an earlier one;
 - inconsistent naming or error handling across the set.

Do NOT re-report anything confined to a single slice; that was already reviewed. If there are no cross-cutting findings, say exactly: "No cross-cutting findings." Under 500 words.

Then, as the FINAL line and nothing after it, print the number of findings you reported, exactly in this form (0 when there are none):
FINDINGS: <number>

TICKETS IN THIS PLAN:
${spec}

COMMITS:
${commits}

COMBINED DIFF:
${diff}`,
    repoRoot,
  );

  // The last such line, with the emphasis a model asked for a plain line often
  // adds. No line is no count, and is reported as that: the same fail-closed
  // reading the spec review gives a missing VERDICT.
  const counts = [
    ...(answer ?? "").matchAll(/^[\s>*`_]*FINDINGS:[*`_]*[ \t]*(\d+)/gm),
  ];
  const last = counts[counts.length - 1]?.[1];
  const findings = last === undefined ? null : Number(last);
  const crossCutting = !answer
    ? "(plan review did not return)"
    : findings === null
      ? `${answer}\n\n(no parseable FINDINGS line — reported as no result)`
      : answer;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const body = `# Plan review — ${scope}\n\n${crossCutting}\n`;
  const path = saveReport(`plan-${stamp}.md`, body);
  console.log(`\n${crossCutting}\n`);
  console.log(`  report saved: ${path}`);
  return { findings, path };
}

// ─── landing ──────────────────────────────────────────────────────────────

const commitsAhead = (n: TicketId) =>
  run(["git", "log", "--oneline", `${baseBranch}..HEAD`], {
    cwd: worktreeFor(n),
    allowFail: true,
  })
    .out.split("\n")
    .filter((l) => l.trim()).length;

/** Nothing modified, staged or untracked; the markers are excluded by `init`. */
const isClean = (n: TicketId) =>
  !run(["git", "status", "--porcelain"], {
    cwd: worktreeFor(n),
    allowFail: true,
  }).out.trim();

/**
 * Under `--auto`, a slice counts as finished when its session is gone and it
 * left commits behind — no `slice-done.sh`. `occupied` rather than
 * `hasSession` on purpose: it also covers the launch grace window, so a
 * worktree prepped seconds ago whose tab has not opened yet is not read as a
 * session that closed. The commits check comes before the gates only to keep
 * an idle prepped worktree from printing "nothing to land" every round.
 *
 * Not while it waits on the DB lock: the skill tells a slice refused at
 * `claim` to commit what it has OUTSIDE the exclusive paths and exit, and
 * without this clause that exit, with those commits behind it, would read as
 * a finished ticket and land half of one.
 *
 * And not when its session crashed, or no session has worked on it since its
 * prep. On consumer-a a slice with one commit
 * and five uncommitted files counted as finished once its stale marker was
 * cleared, and the land refused it for a dirty tree and parked it where no
 * session is ever relaunched. Both of these send such a slice to `runnable`
 * instead, which relaunches it:
 *  - `.slice-interrupted`, the direct evidence: see `INTERRUPTED_MARKER`;
 *  - a dirty tree, for the other ways a marker goes missing: a person deleted
 *    it by hand, or a dispatcher from before the check was running. A session
 *    that finished commits its work.
 * An agent that ended with 0 in the middle of its work still reads as finished,
 * with a clean tree. There, the review is what catches half a ticket.
 *
 * Nor with a git operation in progress in its worktree: see `inProgress`.
 */
const autoFinished = (n: TicketId) =>
  !handsOff(n) &&
  !occupied(n) &&
  !isWaitingOnLock(n) &&
  !wasInterrupted(n) &&
  commitsAhead(n) > 0 &&
  isClean(n);

/**
 * The gate lock's directory, in the common git dir every worktree shares.
 * Read once: the main checkout's git dir does not move during a run.
 */
let gatesLockDir: string | undefined;
const gatesLock = () => {
  gatesLockDir ??= join(
    run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]).out,
    "azelf-gates.lock",
  );
  return gatesLockDir;
};

/**
 * One gate run per repo at a time. This process already gates one slice at a
 * time; the lock stops a second dispatcher's gates running on top of them,
 * which on consumer-a meant a load average near 30 and green slices parked on
 * test timeouts. Waits for as long as the holder is running: this round has
 * nothing to do until its gates have run, and a holder that dies is taken
 * over. The sessions' own test runs are not covered; that is what a gate's
 * `retries` is for. The caller releases it, in a `finally`.
 */
function takeGatesLock(n: TicketId): void {
  acquire(gatesLock(), {
    pid: process.pid,
    label: ref(n),
    onWait: (h) =>
      console.log(
        h
          ? `  waiting for ${h.label}'s gates (another dispatcher, pid ${h.pid}) …`
          : "  waiting for the gate lock …",
      ),
    onTakeover: (h) =>
      console.log(
        `  took over the gate lock${
          h ? ` from ${h.label} (pid ${h.pid})` : ""
        } — that process is no longer running`,
      ),
  });
}

/**
 * Gates that passed only on a retry: per slice from its last gate run, and
 * per LANDED slice for the end of the run. A pass on a retry lands, and the
 * summary names it, so a flaky suite is seen and not buried.
 */
const flakyGates = new Map<TicketId, Flaky[]>();
const landedOnRetry = new Map<TicketId, Flaky[]>();

/** The gates that ran on a slice and passed, and those its diff did not reach. */
type GateRun = { ran: string[]; skipped: Gate[] };
/**
 * How `--gates` differs from a land's gate run: no land follows, so a gate
 * that judges the pushed commit (`landOnly`) is skipped; and a session
 * checking itself (`azelf gates`, `--no-lock`) does not wait for the gate lock.
 * `--keep-going` goes on after a red gate; see `runGates`.
 */
type GatesByHand = { byHand?: boolean; lock?: boolean; keepGoing?: boolean };
/** Set by `gatesPass` when it passes; read by the reviews through `alreadyRan`. */
const gateRuns = new Map<TicketId, GateRun>();
/** The failing gate's output, from the last `gatesPass` that failed on a gate. */
const gateFailures = new Map<TicketId, string>();
/** The same failures as `runGates` gave them, with their whole output. */
const redGates = new Map<TicketId, GateFailure[]>();
/**
 * Set by `gatesPass` when what failed could not judge the slice (CI that never
 * started), with the gate's line. `tryLand` parks such a slice as `ci`.
 */
const gatesUnavailable = new Map<TicketId, string>();
/**
 * Set by `gatesPass` under --no-ci: the names of the CI gates it skipped that
 * would have run on this slice, judged by their `when`. `tryLand` notes them
 * in landed-without-ci.md once the slice has landed.
 */
const skippedForNoCi = new Map<TicketId, string[]>();
/**
 * Set by `gatesPass` when it stopped before a local gate because a gate that waits
 * for CI had given the gate slot back and there was none to take again. Nothing
 * was judged, and `tryLand` goes on in a later round.
 */
const gatesPutOff = new Set<TicketId>();
/** Thrown out of `runGates` for that. */
class NoGateSlot extends Error {}

/**
 * Re-run the quality gates against a finished slice, in its own worktree,
 * before landing it.
 *
 * This is the whole safety argument for automating the land at all. The slice
 * has already claimed its gates were green — `/implement` runs them and the
 * acceptance criteria demand them — but "the agent said so" is not a check.
 * Landing pushes to master and unblocks downstream tickets that will build on
 * this, so the cost of a bad land is paid by every slice after it.
 *
 * WHICH gates, and what each one has to be careful about, is the project's
 * business and lives in slice.config.ts under `gates` — the tsc baseline
 * diff, the linter that must be `check` and never `--apply`. This function
 * owns only what is the dispatcher's: that the worktree is clean and has
 * something to land, and that a gate which writes to the tree is a failed
 * gate whatever it reported (enforced in runGates).
 */
function gatesPass(
  n: TicketId,
  changed: string[],
  opts: GatesByHand = {},
): boolean {
  flakyGates.delete(n);
  gateRuns.delete(n);
  gateFailures.delete(n);
  redGates.delete(n);
  gatesUnavailable.delete(n);
  skippedForNoCi.delete(n);
  gatesPutOff.delete(n);
  const wt = worktreeFor(n);
  const fail = (why: string) => {
    console.log(`  ✗ ${ref(n)} not landed — ${why}`);
    return false;
  };

  if (worktreeDirty(n)) {
    return fail(DIRTY_WORKTREE);
  }
  // `tryLand` parks that case before it gets here, as a land and not as red
  // gates; this is for `--gates`, which judges the worktree as it sits.
  if (changed.length === 0) {
    return fail(
      `nothing to check — ${branchFor(n)} adds nothing to ${baseBranch}`,
    );
  }

  // By hand there is no land, so a gate that judges the pushed commit (CI)
  // has nothing to judge: it would wait its whole deadline for a run that
  // never starts. Skipped, and said to be, so "passes every gate" is read
  // as what it is — the local gates. Under --no-ci the same gates are skipped
  // at the land, and the ones this slice would have run are kept for the
  // record of lands without CI.
  const gates =
    opts.byHand || noCi
      ? config.gates.filter((g) => !g.landOnly)
      : config.gates;
  for (const g of config.gates) {
    if (gates.includes(g)) continue;
    console.log(
      opts.byHand
        ? `  skipped \`${g.name}\` — it judges the pushed commit, and runs at the land`
        : `  skipped \`${g.name}\` — --no-ci`,
    );
  }
  if (noCi && !opts.byHand) {
    const wouldRun = config.gates.filter(
      (g) => g.landOnly && gateApplies(g, changed),
    );
    if (wouldRun.length) {
      skippedForNoCi.set(
        n,
        wouldRun.map((g) => g.name),
      );
    }
  }

  // A gate scoped by `when` to paths this slice does not touch is skipped,
  // and said to be, so a green land is never read as "the native build ran".
  // runGates makes the same decision; it is printed here, before the wait for
  // the gate lock, so the count below is the gates that will run.
  const skipped = gates.filter((g) => !gateApplies(g, changed));
  for (const g of skipped) {
    console.log(
      `  skipped \`${g.name}\` — ${ref(n)} touches none of ${(
        g.when ?? []
      ).join(", ")}`,
    );
  }
  const willRun = gates.filter((g) => !skipped.includes(g));
  console.log(
    `  running ${willRun.length} gate(s) for ${ref(n)} (${
      changed.length
    } files)${
      willRun.length
        ? `: ${willRun.map((g) => gateLabel(g.name)).join(", ")}`
        : ""
    } …`,
  );

  // `azelf gates` does not take the lock: it is a session's own check, and would
  // wait behind a land's gates, CI included, for nothing it needs.
  const lock = opts.lock ?? true;
  if (lock) takeGatesLock(n);
  // At a land each gate that runs here has the gate slot, and one that waits for
  // CI gives it back: that can take an hour and uses nothing of this machine.
  const slotted = opts.byHand
    ? gates
    : gates.map(
        (g): Gate => ({
          ...g,
          run: (ctx) => {
            if (g.landOnly) giveGateSlot();
            else if (!takeGateSlot(n)) throw new NoGateSlot();
            return g.run(ctx);
          },
        }),
      );
  const green: GateEnd[] = [];
  let result: ReturnType<typeof runGates>;
  try {
    result = runGates(slotted, {
      worktree: wt,
      // The main checkout is the baseline: it sits on the base branch the slice
      // was just rebased onto, so its errors are exactly the standing debt.
      baselineDir: repoRoot,
      changedFiles: changed,
      exec: (cmd, cwd) => run(cmd, { cwd, allowFail: true, inOrder: true }),
      log: (line) => console.log(`    ${line}`),
      onGateEnd: (end) => {
        console.log(`    ${gateLine(end)}`);
        if (end.ok) green.push(end);
      },
      keepGoing: opts.keepGoing,
    });
  } catch (e) {
    if (!(e instanceof NoGateSlot)) throw e;
    gatesPutOff.add(n);
    return false;
  } finally {
    if (lock) release(gatesLock(), process.pid);
  }
  for (const f of result.flaky) {
    console.log(
      `  ⚠ \`${f.gate}\` failed, then passed on retry ${f.retry} — flaky under load`,
    );
  }
  const kept = keepGreenOutput(wt, green);
  if (kept) {
    console.log(
      `  output of the green gates: ${kept}${
        opts.byHand ? "" : " (until the land removes the worktree)"
      }`,
    );
  }
  if (result.ok) {
    if (result.flaky.length) flakyGates.set(n, result.flaky);
    gateRuns.set(n, {
      ran: willRun.map((g) => g.name),
      skipped,
    });
    return true;
  }

  const DETAIL_LINES = 10;
  const detail = result.detail ?? [];
  const whole = keepGateOutput(wt, result.failures);
  redGates.set(n, result.failures);
  gateFailures.set(
    n,
    [
      result.why,
      ...detail,
      ...(whole ? [`The whole output is in ${whole}.`] : []),
    ].join("\n"),
  );
  // One red gate is named by the line `fail` prints. After `--keep-going`
  // each gets its own, with its lines under it.
  const several = result.failures.length > 1;
  for (const f of result.failures) {
    if (several) console.log(`  ✗ ${f.why}`);
    const lines = f.detail ?? [];
    if (lines.length) {
      console.log(
        lines
          .slice(0, DETAIL_LINES)
          .map((l) => `      ${l}`)
          .join("\n"),
      );
      if (lines.length > DETAIL_LINES) {
        console.log(`      … ${lines.length - DETAIL_LINES} more`);
      }
    }
  }
  if (whole) console.log(`      whole output: ${whole}`);
  if (result.unavailable) {
    gatesUnavailable.set(n, result.why);
    return fail(result.why);
  }
  return fail(several ? `${result.failures.length} gates are red` : result.why);
}

/**
 * Does git ignore this path in this worktree? A file it does not ignore is an
 * untracked change, and a slice with one is not clean and does not land. So
 * anything azelf writes into a worktree asks first: the exclude block is
 * whatever `azelf init` last wrote there.
 */
function ignoredIn(wt: string, path: string): boolean {
  return run(["git", "check-ignore", "-q", path], {
    cwd: wt,
    allowFail: true,
  }).ok;
}

/**
 * All of a red gate's output, kept when the lines shown are not all of it. Its
 * path, or null. On consumer-b's Frontend #148 the runner printed the red part
 * first and a table of about 130 lines after it, so the tail held no name, and
 * finding out which part was red took a second full run: eight minutes at load 35.
 * After `--keep-going` each red gate's output is there under its name.
 */
function keepGateOutput(wt: string, red: GateFailure[]): string | null {
  const cut = red.some(
    (f) =>
      f.output &&
      f.output.split("\n").filter((l) => l.trim()).length >
        (f.detail ?? []).length,
  );
  if (!cut) return null;
  const dir = ".slice-reviews";
  if (!ignoredIn(wt, `${dir}/last-gate.log`)) return null;
  mkdirSync(join(wt, dir), { recursive: true });
  const path = join(wt, dir, "last-gate.log");
  const text =
    red.length === 1
      ? red[0]?.output ?? ""
      : red
          .map(
            (f) =>
              `── \`${f.gate}\`\n${f.output ?? (f.detail ?? []).join("\n")}`,
          )
          .join("\n\n");
  writeFileSync(path, text.endsWith("\n") ? text : `${text}\n`);
  return path;
}

/**
 * What the green gates of a run printed, each under its name, so a session that
 * needs a number from the suite reads it instead of running the suite again.
 * Its path, or null when there is nothing to keep. Beside `last-gate.log`
 * and not in it: that one is the red gates', and a run can have both. The
 * last run's file never outlives it: a run that keeps nothing removes it.
 */
function keepGreenOutput(wt: string, green: GateEnd[]): string | null {
  const dir = ".slice-reviews";
  const name = "last-gates-green.log";
  if (!ignoredIn(wt, `${dir}/${name}`)) return null;
  const path = join(wt, dir, name);
  if (!green.some((g) => g.output?.trim())) {
    rmSync(path, { force: true });
    return null;
  }
  mkdirSync(join(wt, dir), { recursive: true });
  const text = green
    .filter((g) => g.output !== undefined)
    .map((g) => `── \`${g.gate}\`\n${g.output?.trimEnd() || "(no output)"}`)
    .join("\n\n");
  writeFileSync(path, `${text}\n`);
  return path;
}

/**
 * Land one finished slice. Serial by construction — the caller lands at most
 * one per round, because every land is a fast-forward of the SAME master in
 * the SAME main worktree, and two at once would race each other.
 *
 * Never fatal: a slice that can't land (master moved, main worktree dirty,
 * gates red) is reported and left exactly as it was, to be retried next round
 * or landed by hand.
 */
/**
 * Bring a finished slice up to date with master before it is judged.
 *
 * `slice-land.sh` is fast-forward-only, so a branch is landable only while
 * master is still its ancestor — and **every land breaks that for every other
 * pending branch**. Land one slice out of a wave of three and the other two
 * become unlandable in the same instant, which is not an edge case but the
 * normal course of a wave finishing. Without this the dispatcher lands exactly
 * one slice per wave and then retries the rest forever.
 *
 * Rebasing here rather than in `slice-land.sh` is deliberate: it puts the
 * branch on its true final base BEFORE the gates run, so what gets tested is
 * what actually lands. Gating on stale-but-green is how a wave of individually
 * passing slices lands a broken master.
 *
 * A conflict is left entirely alone — aborted, reported, and the slice stays
 * exactly as its agent left it. This function ABORTS EVEN WHEN A RESOLVER IS
 * AVAILABLE, and that is deliberate: `resolveConflict` re-runs `git rebase`
 * itself and hits the same conflicts deterministically, which costs one extra
 * rebase and keeps "leaves nothing behind" an unconditional property of this
 * function. The alternative — handing the resolver a mid-rebase worktree —
 * makes that contract depend on what the caller does next, and leaves a parked
 * worktree sitting in a half-finished rebase for whoever opens it.
 *
 * The conflicted paths come back rather than being printed here, because who
 * prints them depends on what happens next: the escalation prompt shows them
 * next to the `[a]` option, and the resolver puts them in its prompt.
 */
function rebaseOntoBase(t: Ticket): { ok: boolean; conflicted: string[] } {
  const wt = worktreeFor(t.id);
  if (
    run(["git", "merge-base", "--is-ancestor", baseBranch, "HEAD"], {
      cwd: wt,
      allowFail: true,
    }).ok
  ) {
    return { ok: true, conflicted: [] };
  }

  console.log(
    `  ${ref(t.id)} is behind ${baseBranch} — rebasing before the gates …`,
  );
  if (run(["git", "rebase", baseBranch], { cwd: wt, allowFail: true }).ok) {
    return { ok: true, conflicted: [] };
  }

  // Name the files BEFORE aborting — after the abort there is nothing left to
  // inspect, and "it conflicts" alone means whoever picks this up has to
  // reproduce the rebase just to learn where. In practice the answer is
  // usually the same: two slices in one wave both appended to the shared
  // locale files and the shared test file.
  const conflicted = run(["git", "diff", "--name-only", "--diff-filter=U"], {
    cwd: wt,
    allowFail: true,
  })
    .out.split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  run(["git", "rebase", "--abort"], { cwd: wt, allowFail: true });
  return { ok: false, conflicted };
}

/**
 * Per stop of the rebase, not per resolution: the resolver is called once for
 * each commit that conflicts. Longer than the review's ten minutes, because
 * this one has tools: it reads files, edits them, and may run the project's
 * checks. A review that times out costs a review; this one times out into
 * files still holding markers, which the stop check below catches — so the
 * budget is generous and the check is strict.
 */
const RESOLVE_TIMEOUT_MS = 20 * 60 * 1000;

/** One headless run of the resolver. The land's gate slot is given back for it. */
function runResolver(argv: string[], wt: string) {
  giveGateSlot();
  return run(argv, {
    cwd: wt,
    allowFail: true,
    timeoutMs: RESOLVE_TIMEOUT_MS,
  });
}

/** A path inside a worktree's git dir — `rebase-merge` and friends. */
function gitPath(wt: string, name: string): string {
  const { ok, out } = run(["git", "rev-parse", "--git-path", name], {
    cwd: wt,
    allowFail: true,
  });
  const p = out.trim();
  // Asked rather than assumed: a slice lives in a linked worktree, so its git
  // dir is `.git/worktrees/<name>` in the main checkout and `<wt>/.git` is a
  // file pointing there. `join(wt, ".git", "rebase-merge")` would be a path
  // that never exists, which reads as "no rebase in progress" — the exact
  // wrong answer, and one that fails open.
  if (!ok || !p) return join(wt, name);
  return isAbsolute(p) ? p : join(wt, p);
}

const changedIn = (wt: string, range: string): string[] =>
  run(["git", "diff", "--name-only", range], { cwd: wt, allowFail: true })
    .out.split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * A git path list, NUL-separated so a path is never quoted: the stop check
 * compares these lists with each other, and `git status` quotes a path with a
 * space in it where `git diff --name-only` does not.
 */
const pathsFrom = (wt: string, args: string[]): string[] =>
  run(["git", ...args, "-z"], { cwd: wt, allowFail: true })
    .out.split("\0")
    .filter(Boolean);

const unmergedIn = (wt: string): string[] =>
  pathsFrom(wt, ["diff", "--name-only", "--diff-filter=U"]);

const rebaseInProgress = (wt: string): boolean =>
  existsSync(gitPath(wt, "rebase-merge")) ||
  existsSync(gitPath(wt, "rebase-apply"));

/** What each git-dir entry means is in progress, in the order `handWork` asks. */
const IN_PROGRESS: [string, string][] = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
];

/**
 * The git operation left in progress in a worktree ("rebase", "merge", …),
 * or null when there is none. One `rev-parse` for all five paths, because
 * this is asked for every open worktree every round.
 */
function handWork(wt: string): string | null {
  const { ok, out } = run(
    ["git", "rev-parse", ...IN_PROGRESS.flatMap(([p]) => ["--git-path", p])],
    { cwd: wt, allowFail: true },
  );
  const paths = out.split("\n").map((l) => l.trim());
  // A worktree git cannot read has nothing in progress that git would know
  // about either; the land's own checks say what is wrong with it.
  if (!ok || paths.length < IN_PROGRESS.length) return null;
  for (const [i, [, what]] of IN_PROGRESS.entries()) {
    const p = paths[i] as string;
    if (existsSync(isAbsolute(p) ? p : join(wt, p))) return what;
  }
  return null;
}

/**
 * Worktrees with a git operation in progress, by ticket, read at the top of
 * every round by `noteHandWork`. Such a slice is not landed, not relaunched,
 * and not finished under --auto. It is not parked either, and it keeps the
 * run from stopping: it waits on a person, and is back in the run the round
 * the operation ends.
 *
 * The land is why. `rebaseOntoBase` starts its own rebase when the branch is
 * behind the base. With someone's rebase already in progress that one fails,
 * and its cleanup `git rebase --abort` aborts THEIRS and throws their
 * resolution away. That happens whenever the base moved after they started,
 * which two dispatchers landing onto one base make routine; it was reproduced
 * in a scratch repo on 2026-09-24. While the base stands still the symptom is
 * milder: the gates refuse a dirty tree and blame the slice for it.
 *
 * Not closed: the seconds between a hand commit and the hand rebase after it.
 * The commit moves the branch, which un-parks the slice, and a land in that
 * gap starts its own rebase first. The person's `git rebase` then fails with
 * git's "already a rebase-merge directory": seen, and nothing lost.
 */
const inProgress = new Map<TicketId, string>();

/**
 * Where `resolveConflict` says a rebase is its own: a file inside the
 * rebase's state directory, so it goes when the rebase does, however that
 * ends. A dispatcher killed mid-resolution leaves the rebase stopped with this
 * in it, and nothing will ever finish that rebase — not the person
 * `noteHandWork` would otherwise say is fixing it by hand.
 */
const RESOLVER_MARK = "azelf-resolver";
function resolverMark(wt: string): string | null {
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    const p = gitPath(wt, dir);
    if (existsSync(p)) return join(p, RESOLVER_MARK);
  }
  return null;
}

/** The resolver that left this worktree's rebase, if it is no longer running. */
function deadResolver(wt: string): Owner | null {
  const mark = resolverMark(wt);
  if (!mark) return null;
  let text: string;
  try {
    text = readFileSync(mark, "utf8");
  } catch {
    return null;
  }
  const o = parseOwner(text);
  return o && !isRunning(o) ? o : null;
}

/** The ones announced, so each is printed once when seen and once when it ends. */
const announced = new Set<TicketId>();

/**
 * Holds on this run's worktrees, by ticket: `azelf hold`, or any lock git has
 * on one (see slice-hold.ts). Read at the top of every round by `noteHolds`.
 * A held slice is what a worktree with a rebase in progress is (`inProgress`):
 * not landed, relaunched, rebased or finished under --auto, not parked, and it
 * keeps the run from stopping. Its release is the person's signal, and a
 * branch they moved under the hold retries a parked land the round after.
 */
const holds = new Map<TicketId, Hold>();
/**
 * What was said of each hold: the reason it was announced with, so a changed
 * one is said again, when that was, and whether the reminder has followed.
 */
const holdsSaid = new Map<
  TicketId,
  { reason: string; at: number; reminded: boolean }
>();

/** Someone is working in it by hand: a git operation in progress, or a hold. */
const handsOff = (n: TicketId) => inProgress.has(n) || holds.has(n);

/** Fill `holds` from git: one `git worktree list`. */
function readHolds(tickets: Ticket[]): void {
  const locked = locks(repoRoot);
  holds.clear();
  for (const t of tickets) {
    if (!t.open) continue;
    const h = locked.get(canonicalPath(worktreeFor(t.id)));
    if (h) holds.set(t.id, h);
  }
}

/**
 * Read once a round. A hold is said once when seen, with the git operation in
 * progress under it if there is one, and once when it goes. One that still
 * stands `quietAfterMinutes` after it was said is said once more, whole: by
 * then the first line is far up the log. Counted from that line and not from
 * the hold's own time, so a run started over an old hold does not say it
 * twice in its first round.
 *
 * A slice that held itself (`slice-done.sh --hand-over`) is waiting on a
 * person who may not know what comes after the release, so its line says.
 * `.slice-interrupted` is what makes the relaunch true: see `autoFinished`.
 */
function noteHolds(tickets: Ticket[]): void {
  readHolds(tickets);
  const now = Date.now();
  for (const [id, h] of holds) {
    const said = holdsSaid.get(id);
    const again = said?.reason === h.reason;
    if (
      again &&
      (said.reminded ||
        quietAfterMinutes <= 0 ||
        now - said.at < quietAfterMinutes * 60_000)
    ) {
      continue;
    }
    holdsSaid.set(id, { reason: h.reason, at: now, reminded: again });
    const wt = worktreeFor(id);
    const what = handWork(wt);
    console.log(
      `${again ? `\n[round ${round}] ` : "  "}${ref(id)} is ${
        again ? "still " : ""
      }${describeHold(h)}${
        what ? `, with a ${what} in progress in its worktree` : ""
      } — not landing or relaunching it until ${releaseCommand(id, wt, h)}${
        h.azelf && h.by === SESSION_HOLDER
          ? ", then tell its session to go on, or finish it by hand and run ./scripts/slice-done.sh in its worktree — a session that has ended is started again"
          : ""
      }`,
    );
  }
  for (const id of [...holdsSaid.keys()]) {
    if (holds.has(id)) continue;
    holdsSaid.delete(id);
    const t = tickets.find((o) => o.id === id);
    if (!t?.open) continue;
    // A rebase still in progress is noteHandWork's to say, this same round.
    console.log(
      hasWorktree(id) && handWork(worktreeFor(id))
        ? `  ${ref(id)} is no longer held.`
        : `  ${ref(id)} is no longer held — back in the run.`,
    );
  }
}

function noteHandWork(tickets: Ticket[]): void {
  for (const t of tickets) {
    if (!t.open) {
      inProgress.delete(t.id);
      announced.delete(t.id);
      continue;
    }
    const what = hasWorktree(t.id) ? handWork(worktreeFor(t.id)) : null;
    if (what) inProgress.set(t.id, what);
    else inProgress.delete(t.id);
    // Under a hold the hold's line says it, and names who: the work in
    // progress is theirs. Forgotten as announced, so a rebase still going
    // when the hold is released is said then.
    if (holds.has(t.id)) {
      announced.delete(t.id);
      continue;
    }
    // Recorded but not announced while a session runs there: that is the
    // agent's own rebase, and a running session is neither landed nor
    // relaunched anyway. Recording it still covers the session ending
    // mid-operation, which leaves the same state a person would. A session
    // that said done and is still open can be the one rebasing, and `occupied`
    // no longer counts it.
    if (
      what &&
      !announced.has(t.id) &&
      !occupied(t.id) &&
      !startingSession(t.id)
    ) {
      announced.add(t.id);
      const wt = worktreeFor(t.id);
      const gone = what === "rebase" ? deadResolver(wt) : null;
      console.log(
        gone
          ? `  ${ref(
              t.id,
            )}: a rebase is in progress in its worktree, left by the conflict resolver of a dispatcher that is no longer running (pid ${
              gone.pid
            }). Nothing will finish it: finish it by hand, or git -C ${wt} rebase --abort — either way it is back in the run once the rebase is over.`
          : `  ${ref(
              t.id,
            )}: a ${what} is in progress in its worktree, with no session running there — someone is fixing it by hand, most likely. Not landing or relaunching it until the ${what} is finished or aborted.`,
      );
    } else if (!what && announced.delete(t.id)) {
      console.log(
        `  ${ref(
          t.id,
        )}: nothing is in progress in its worktree any more — back in the run.`,
      );
    }
  }
}

/** Which of these files, relative to the worktree, hold conflict markers. */
const withMarkers = (wt: string, files: string[]): string[] =>
  files.filter((f) => {
    try {
      return hasConflictMarkers(readFileSync(join(wt, f), "utf8"));
    } catch {
      // Deleted by the resolution, or not text. Neither can hold a marker.
      return false;
    }
  });

/**
 * The instruction the resolver is given, once per stop of the rebase. Every
 * rule in it is here because something went wrong without it in consumer-a's
 * first three-slice wave, and the last paragraph because of its fourth: told
 * to finish the rebase itself, the resolver needed `git add`, which its
 * permission mode does not grant, and correct resolutions were thrown away
 * with the rebase still in progress.
 */
function resolvePrompt(
  t: Ticket,
  conflicted: string[],
  landedCommits: string,
  replaying: string,
): string {
  return `You are resolving a git conflict in this worktree. That is the whole job.

Branch \`${branchFor(
    t.id,
  )}\` is being rebased onto \`${baseBranch}\`. The rebase is IN PROGRESS in this directory and has stopped${
    replaying ? ` replaying ${replaying}` : ""
  } on conflicts in:

${conflicted.map((f) => `  ${f}`).join("\n")}

WHAT THIS BRANCH IS FOR — ticket ${ref(t.id)}, ${t.title}:

${ticketBody(t.id)}

WHAT IT IS REBASING OVER — commits already on ${baseBranch} that it does not have:

${landedCommits || "(none listed)"}

RULES. These are not advice; a resolution that breaks one of them is thrown away.

1. "Keep both sides" is only valid when git's \`=======\` falls on a BLOCK
   BOUNDARY. It is wrong for import lists, JSON objects, union types, and any
   conflict whose split runs through a brace, a bracket or a call. Concatenating
   the two sides of a conflict that split a \`describe(...)\` body is how this
   rule got written: it produced \`error TS1005: '}' expected\` in ten files.
   Read what the braces actually do before you keep both halves.
2. Never resolve by discarding one side. Both sides are work somebody meant. If
   the two genuinely cannot coexist, STOP: leave the files exactly as they are
   and print one line starting \`IRRECONCILABLE:\` that says what the
   disagreement is. Stopping is a correct outcome and it is much better than a
   plausible-looking wrong merge.
3. Both intents matter. The ticket above says what this branch is trying to do;
   the commit list says what it is landing on top of. The resolved file has to
   still do both.
4. Verify before you say you are done: no \`<<<<<<<\`, \`=======\` or \`>>>>>>>\`
   left in the files above, and the files you touched still parse.
   ${checksSentence()}
5. Resolve the conflict and NOTHING ELSE. Edit only the files listed above. Do
   not rename anything, do not take the opportunity to improve the code you are
   looking at. The diff you produce should be explicable as "this is what the
   two sides together mean". A change anywhere else fails the resolution.

HOW TO FINISH: edit the conflicted files until they are resolved, and stop. Do
not run \`git add\`, \`git rebase --continue\`, \`git rebase --abort\`,
\`git commit\`, \`git reset\` or \`git stash\`: azelf stages the files above and
continues the rebase itself once you have finished, and calls you again if the
next commit stops too. Reading git — \`git diff\`, \`git log\`, \`git show\` — is
fine. To resolve a conflict by deleting a file, delete it.`;
}

/** What the resolver may run: the config's `resolverCommands`, or nothing. */
const resolverCommands: string[] = config.resolverCommands ?? [];

/**
 * The checks half of the resolver's rules, by what it may run. A headless run
 * can run nothing it was not allowed, and a prompt that asked for "the
 * project's checks" anyway got "every Python call in this session was
 * refused" on consumer-b, and a resolution nobody had tested.
 */
const checksSentence = (): string =>
  resolverCommands.length
    ? `The checks you may run, and the only commands you may run: ${resolverCommands
        .map((c) => `\`${c}\``)
        .join(", ")}. Run them before you finish.`
    : "You cannot run commands in this session. azelf runs the project's gates after you, and calls you once more with their output if they are red.";

/**
 * The prompt for the one repair round: the gates are red right after a
 * resolution, and the resolver that made it gets their output and the files
 * this branch changes. A repair is held to the resolution's rules, and to one
 * more: it fixes the merge, not the test that caught it.
 */
function repairPrompt(t: Ticket, editable: string[], failure: string): string {
  return `An earlier headless run resolved a rebase conflict on branch \`${branchFor(
    t.id,
  )}\`, azelf accepted the resolution, and the project's gates are now RED. Fix the resolution so they pass. That is the whole job.

WHAT THE GATES SAID:

${failure
  .split("\n")
  .map((l) => `  ${l}`)
  .join("\n")}

WHAT THIS BRANCH IS FOR — ticket ${ref(t.id)}, ${t.title}:

${ticketBody(t.id)}

RULES. These are not advice; a repair that breaks one of them is thrown away.

1. Edit only the files this branch changes:

${editable.map((f) => `  ${f}`).join("\n")}

   A change anywhere else fails the repair.
2. Fix the merge, not the check. A gate that says the merged result is wrong is
   right until you have read both sides and found otherwise. Do not weaken, skip
   or delete a test to make it pass.
3. Both sides' work stays. If the gates cannot go green without discarding one
   side, STOP: change nothing and print one line starting \`IRRECONCILABLE:\`
   that says why.
4. Verify before you say you are done: the files you touched still parse, and
   no conflict markers. ${checksSentence()}

HOW TO FINISH: edit the files and stop. Do not run \`git add\`, \`git commit\`,
\`git reset\`, \`git stash\` or \`git rebase\`: azelf commits your edit itself and
runs the gates again. Reading git is fine.`;
}

// The waits between tries of a git write that met a held index lock, in units
// of LOCK_RETRY_MS: 63 units, about 16 s at the default. SLICE_LOCK_RETRY_MS
// scales them, so a test can hold a lock without holding the suite for 16 s.
const LOCK_BACKOFF = [1, 2, 4, 8, 16, 32];
const LOCK_RETRY_MS = Number(process.env.SLICE_LOCK_RETRY_MS ?? 250);
const LOCK_WAIT_S = Math.round(
  (LOCK_BACKOFF.reduce((a, b) => a + b, 0) * LOCK_RETRY_MS) / 1000,
);

/**
 * One git write in a worktree, tried again while another process holds its
 * index lock. `lock` is the lock file when the last try still failed on it,
 * and null otherwise. See `heldIndexLock` for why only a lock is retried.
 */
function gitWrite(
  args: string[],
  wt: string,
  env?: Record<string, string>,
): { ok: boolean; out: string; lock: string | null } {
  let r = run(["git", ...args], { cwd: wt, allowFail: true, env });
  for (const [i, units] of LOCK_BACKOFF.entries()) {
    if (r.ok || !heldIndexLock(r.out)) break;
    if (i === 0) {
      console.log(
        "     the worktree's index is locked (another git process?) — waiting for it …",
      );
    }
    Atomics.wait(
      new Int32Array(new SharedArrayBuffer(4)),
      0,
      0,
      units * LOCK_RETRY_MS,
    );
    r = run(["git", ...args], { cwd: wt, allowFail: true, env });
  }
  return { ...r, lock: r.ok ? null : heldIndexLock(r.out) };
}

/**
 * The slices whose resolver refused (`IRRECONCILABLE:`) on this attempt, with
 * every file the rebase stopped on up to the refusal. `askAboutBlocked` reads
 * it once, for the collision and the way to re-port by hand.
 */
const refusals = new Map<TicketId, string[]>();

/**
 * Let the agent resolve a rebase conflict, then check its work.
 *
 * The resolver edits and azelf runs the git. For every commit the rebase stops
 * on, the resolver is handed that stop's conflicted files; when it returns,
 * the stop is checked (`stopProblem`: no refusal, no markers left in those
 * files, nothing changed outside them), and only then does this function
 * `git add -A` exactly those files and `rebase --continue`. `-A` so that a
 * resolution which deletes a file stages the deletion: an unmerged path is
 * still in the index, and plain `add` would refuse it.
 *
 * Returns true ONLY if the branch is now rebased, clean and free of conflict
 * markers — the gates are check 5 and `tryLand` runs them immediately after
 * this returns, which is why they are not repeated here.
 *
 * Nothing here trusts the resolver's own report. It gets read into the
 * transcript, and the one line it can say that counts is a refusal
 * (`IRRECONCILABLE:`); everything else is decided from the state of the
 * worktree.
 */
function resolveConflict(t: Ticket, conflicted: string[]): boolean {
  refusals.delete(t.id);
  try {
    return resolveStops(t, conflicted);
  } finally {
    const mark = resolverMark(worktreeFor(t.id));
    if (mark) rmSync(mark, { force: true });
  }
}

function resolveStops(t: Ticket, conflicted: string[]): boolean {
  const argvFor = agent.resolve;
  if (!argvFor) return false;
  const wt = worktreeFor(t.id);
  const branch = branchFor(t.id);

  // The base as a COMMIT, read once. A resolver gets twenty minutes a stop, and
  // a land elsewhere — this run's, or a second dispatcher's — moves the branch
  // name meanwhile. Everything below asks about the commit this resolution
  // rebased onto; a check against the name would compare a finished rebase
  // with a commit that arrived after it, and on consumer-a threw a correct
  // two-stop resolution away for exactly that. `tryLand` rebases again
  // afterwards if the base moved.
  const onto = run(["git", "rev-parse", baseBranch], {
    cwd: wt,
    allowFail: true,
  }).out.trim();
  if (!onto) {
    console.log(
      `     ✗ could not read ${baseBranch} — not attempting a resolution.`,
    );
    return false;
  }

  // Read BEFORE the rebase starts, because all of these are about the branch
  // as its author left it: the file set is what check 6 compares against, the
  // commit count is the most stops the rebase can make, and the commit list is
  // the other slices' work, which the merge-base stops being able to name once
  // the rebase has moved the branch.
  const before = changedIn(wt, `${onto}...${branch}`);
  const head = run(["git", "rev-parse", "HEAD"], {
    cwd: wt,
    allowFail: true,
  }).out.trim();
  const replayed =
    Number(
      run(["git", "rev-list", "--count", `${onto}..${branch}`], {
        cwd: wt,
        allowFail: true,
      }).out.trim(),
    ) || 0;
  const mergeBase = run(["git", "merge-base", onto, branch], {
    cwd: wt,
    allowFail: true,
  }).out.trim();
  const landedCommits = run(
    ["git", "log", "--oneline", onto, "--not", mergeBase || onto],
    { cwd: wt, allowFail: true },
  ).out;

  console.log(
    `\n  resolving ${ref(t.id)}'s conflict with ${baseBranch} (${
      conflicted.length
    } file${conflicted.length === 1 ? "" : "s"}) …`,
  );

  // `rebaseOntoBase` aborted, on purpose — see its comment. Re-run it here to
  // stop on the same conflicts, in this function, where the abort on failure is
  // ours to make.
  if (run(["git", "rebase", onto], { cwd: wt, allowFail: true }).ok) {
    // Not impossible: a land in the same round can move the base branch between
    // the two attempts, and the second one is the one that counts.
    console.log(
      `     ✓ the rebase applied cleanly this time — nothing for the resolver to do.`,
    );
    return true;
  }
  const mark = resolverMark(wt);
  if (mark) {
    writeFileSync(
      mark,
      formatOwner({
        pid: process.pid,
        started: processStart(process.pid) ?? "",
        label: ref(t.id),
        since: new Date().toISOString(),
      }),
    );
  }

  // One entry per stop: the files the resolver was given and what it printed.
  const stops: { files: string[]; out: string }[] = [];
  const report = (verdict: string): string =>
    saveReport(
      `conflict-${t.id}.md`,
      `${verdict}\n\n${
        stops.length
          ? stops
              .map(
                (s, i) =>
                  `### Stop ${i + 1}: ${s.files.join(", ")}\n\n${
                    s.out.trim() || "(the agent printed nothing)"
                  }`,
              )
              .join("\n\n")
          : `### Conflicted files\n\n${conflicted
              .map((f) => `- ${f}`)
              .join("\n")}\n\n(the agent was not run)`
      }\n`,
      `# Conflict resolution — ${ref(t.id)} ${t.title}`,
    );

  const give = (why: string): boolean => {
    run(["git", "rebase", "--abort"], { cwd: wt, allowFail: true });
    // An abort is not enough on its own: a rebase that got through every stop
    // can still fail the final check — markers in a file that never conflicted,
    // a tree dirty afterwards. There is no rebase left to abort by then, so
    // without this the branch keeps the bad resolution and "the branch is as it
    // was" would be a lie. `head` is this branch's own commit from a moment ago, so the
    // reset discards exactly the resolution and nothing else.
    const now = run(["git", "rev-parse", "HEAD"], {
      cwd: wt,
      allowFail: true,
    }).out.trim();
    if (head && now && now !== head) {
      run(["git", "reset", "--hard", head], { cwd: wt, allowFail: true });
    }
    const path = report(`REJECTED: ${why}`);
    console.log(`     ✗ resolution rejected — ${why}`);
    // A lock that outlasted `gitWrite`'s retries stops the abort as well, and
    // the worktree is left mid-rebase. Said rather than claimed otherwise; the
    // dispatcher leaves a worktree mid-rebase alone, so it waits for a person.
    console.log(
      rebaseInProgress(wt)
        ? `     the rebase could not be aborted either — it is still in progress in ${wt}. Finish or abort it there.`
        : `     the rebase was aborted; the branch is as it was.`,
    );
    console.log(`     transcript: ${path}`);
    return false;
  };

  // A lock still held after every retry is not a moment's contention: a git
  // process that died holding it leaves it behind. `give` aborts as usual, and
  // that abort may meet the same lock; the park line points at the worktree,
  // and removing the file is a person's call, not ours.
  const stillLocked = (lock: string) =>
    `the worktree's index stayed locked for ${LOCK_WAIT_S} s (${lock}) — if no git process is running there, it is stale: remove it and run azelf retry ${t.id}`;

  // What the last `--continue` said, for a rebase that then stops on nothing.
  let continued = "";
  while (rebaseInProgress(wt)) {
    const files = unmergedIn(wt);
    if (files.length === 0) {
      const said = continued
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" ")
        .slice(0, 200);
      return give(
        `the rebase stopped with nothing left conflicted${
          said ? ` — git said: ${said}` : ""
        }`,
      );
    }
    // A commit stops at most once, so a rebase still stopping after one stop
    // per commit is going round in a loop, not making progress.
    if (stops.length > replayed) {
      return give(
        `the rebase stopped ${
          stops.length + 1
        } times replaying ${replayed} commit(s)`,
      );
    }
    if (stops.length > 0) {
      console.log(
        `     the next commit stops too (${files.length} file${
          files.length === 1 ? "" : "s"
        }) — resolving that …`,
      );
    }

    const replaying = run(
      ["git", "log", "-1", "--format=%h %s", "REBASE_HEAD"],
      { cwd: wt, allowFail: true },
    );
    // The resolver edits the files with its own tools, so the prompt's `\0`
    // never becomes a file's byte.
    const argv = argvFor(
      argSafe(
        resolvePrompt(
          t,
          files,
          landedCommits,
          replaying.ok ? replaying.out.trim() : "",
        ),
      ),
      { commands: resolverCommands, ...atReviewEffort },
    );
    if (!argv) return give("the agent declined the headless run");
    const { out } = runResolver(argv, wt);
    stops.push({ files, out });

    const given = new Set(files);
    const problem = stopProblem({
      output: out,
      markerFiles: withMarkers(wt, files),
      stray: [
        ...new Set([
          ...pathsFrom(wt, ["diff", "--name-only"]),
          ...pathsFrom(wt, ["ls-files", "--others", "--exclude-standard"]),
        ]),
      ].filter((p) => !given.has(p)),
    });
    if (problem) {
      if (irreconcilable(out) !== null) {
        refusals.set(t.id, [...new Set(stops.flatMap((s) => s.files))]);
      }
      return give(problem);
    }

    const add = gitWrite(["add", "-A", "--", ...files], wt);
    if (add.lock) return give(stillLocked(add.lock));
    if (!add.ok) return give(`git add failed: ${add.out}`);
    // GIT_EDITOR rather than `-c core.editor`: the environment variable wins
    // over the config, so an exported GIT_EDITOR would otherwise open an
    // editor nobody is at.
    const cont = gitWrite(["rebase", "--continue"], wt, { GIT_EDITOR: "true" });
    // Checked here, because the loop would read a `--continue` that failed on
    // the lock as a rebase that stopped with nothing conflicted.
    if (cont.lock) return give(stillLocked(cont.lock));
    continued = cont.out;
  }

  const after = changedIn(wt, `${onto}...HEAD`);
  const state: ResolutionState = {
    base: `${baseBranch} at ${onto.slice(0, 7)}`,
    rebaseInProgress: rebaseInProgress(wt),
    dirty: run(["git", "status", "--porcelain"], { cwd: wt, allowFail: true })
      .out.split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
    rebased: run(["git", "merge-base", "--is-ancestor", onto, "HEAD"], {
      cwd: wt,
      allowFail: true,
    }).ok,
    markerFiles: withMarkers(wt, after),
  };

  const problem = resolutionProblem(state);
  if (problem) return give(problem);

  const path = report(
    `ACCEPTED: rebased onto ${baseBranch} over ${stops.length} stop(s), clean, no conflict markers. The gates run next.`,
  );
  console.log(
    `     ✓ rebased onto ${baseBranch}, clean, no markers left — the gates run next`,
  );
  // Check 6: reported, never gated. See droppedFiles in slice-resolve.ts for
  // why a legitimate resolution is allowed to drop a file.
  for (const f of droppedFiles(before, after)) {
    console.log(`     ⚠ ${f} was in the diff before and is not now`);
  }
  console.log(`     transcript: ${path}`);
  resolvedByAgent.add(t.id);
  const now = baseHead();
  if (now && now !== onto) {
    console.log(
      `     ${baseBranch} moved during the resolution (${onto.slice(
        0,
        7,
      )} → ${now.slice(0, 7)}) — rebasing onto the new commits …`,
    );
  }
  return true;
}

// ─── a number someone else took ──────────────────────────────────────────

/**
 * The files this slice added under a number its rebased tree has for another
 * file — see "two files, one number" in slice-overlap.ts. Read in the
 * worktree, after the rebase, so `base...HEAD` is exactly this slice.
 */
function numberClashesIn(id: TicketId): NumberClash[] {
  const wt = worktreeFor(id);
  const added = pathsFrom(wt, [
    "diff",
    "--no-renames",
    "--diff-filter=A",
    "--name-only",
    `${baseBranch}...HEAD`,
  ]);
  const dirs = [
    ...new Set(
      added
        .filter((f) => /^\d+[-_]/.test(f.slice(f.lastIndexOf("/") + 1)))
        .map((f) => f.slice(0, f.lastIndexOf("/") + 1)),
    ),
  ];
  if (dirs.length === 0) return [];
  // The whole tree for a numbered file at the top level, which has no
  // directory to name. Not `pathsFrom`: its `-z` would land after the `--`.
  const tree = run(
    [
      "git",
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      "HEAD",
      ...(dirs.includes("") ? [] : ["--", ...dirs]),
    ],
    { cwd: wt, allowFail: true },
  )
    .out.split("\0")
    .filter(Boolean);
  return numberClashes(added, tree, numberedIgnored);
}

/** One park reason for every clash, with the way out by hand. */
function clashReason(clashes: NumberClash[]): string {
  const each = clashes.map(
    (c) =>
      `${c.file} takes a number ${baseBranch} already has for ${c.taken.join(
        ", ",
      )} — the next free one is ${c.to}`,
  );
  return `${each.join(
    "; ",
  )}. Rename it in the worktree, fix what refers to it, and commit — the moved branch retries the land`;
}

/**
 * The instruction for renaming's other half. azelf has already moved the
 * files; what an agent is for is the prose, where "ADR 0015" has to be read
 * to know which of the two 0015s it means.
 */
function renumberPrompt(
  t: Ticket,
  clashes: NumberClash[],
  editable: string[],
): string {
  return `You are updating references after a rename in this worktree. That is the whole job.

Branch \`${branchFor(t.id)}\` — ticket ${ref(t.id)}, ${
    t.title
  } — added files under a number that \`${baseBranch}\` has meanwhile given to another file: a slice cut from the same base took the same "next" number and landed first. azelf has already renamed this branch's files, and nothing is committed yet:

${clashes
  .map(
    (c) =>
      `  ${c.file} → ${c.to}\n    (${baseBranch}'s ${c.taken.join(
        ", ",
      )} keeps the old number)`,
  )
  .join("\n")}

Update what refers to the renamed files: their old names and paths, and the old number where it means one of them — "ADR 0015", a link to it, its own title line.

RULES.

1. Edit only these files, this branch's own:
${editable.map((f) => `   ${f}`).join("\n")}
2. The old number still exists: it now belongs only to ${baseBranch}'s file above. A mention that means THAT file stays as it is. When you cannot tell which one a mention means, leave it.
3. Change nothing else. Do not rename anything back, and do not run \`git add\`, \`git commit\`, \`git mv\`, \`git reset\`, \`git checkout\` or \`git stash\`: azelf commits your edits itself. Reading git is fine.`;
}

/**
 * Give this slice's clashing files the next free numbers, and let the agent
 * rewrite what refers to them. azelf does the git — `git mv`, the stage, the
 * commit — and the agent edits; the same split as `resolveStops`, for the
 * same reason (its permission mode has no git writes). One commit on top of
 * the slice, so the review reads the renumbering as its own change.
 *
 * True only when the new commit is there, the tree is clean, and the clash is
 * gone. Anything else resets the branch to where it was.
 */
function renumber(t: Ticket, clashes: NumberClash[]): boolean {
  const argvFor = agent.resolve;
  if (!argvFor) return false;
  const wt = worktreeFor(t.id);
  const head = run(["git", "rev-parse", "HEAD"], {
    cwd: wt,
    allowFail: true,
  }).out.trim();
  if (!head) return false;
  const moved = new Map(clashes.map((c) => [c.file, c.to]));
  // What the agent may edit: this slice's files, under their new names.
  const editable = changedIn(wt, `${baseBranch}...HEAD`).map(
    (f) => moved.get(f) ?? f,
  );

  console.log(
    `\n  renumbering ${ref(t.id)}'s files — ${baseBranch} took their numbers …`,
  );
  for (const c of clashes) console.log(`     ${c.file} → ${c.to}`);

  let out = "";
  const give = (why: string): boolean => {
    run(["git", "reset", "--hard", head], { cwd: wt, allowFail: true });
    const path = saveReport(
      `renumber-${t.id}.md`,
      `REJECTED: ${why}\n\n${out.trim() || "(the agent printed nothing)"}\n`,
      `# Renumbering — ${ref(t.id)} ${t.title}`,
    );
    console.log(
      `     ✗ renumbering rejected — ${why}; the branch is as it was.`,
    );
    console.log(`     transcript: ${path}`);
    return false;
  };

  for (const c of clashes) {
    const mv = gitWrite(["mv", c.file, c.to], wt);
    if (!mv.ok) return give(`git mv ${c.file} failed: ${mv.out.trim()}`);
  }
  const argv = argvFor(argSafe(renumberPrompt(t, clashes, editable)), {
    commands: resolverCommands,
    ...atReviewEffort,
  });
  if (!argv) return give("the agent declined the headless run");
  out = runResolver(argv, wt).out;

  const allowed = new Set([...editable, ...moved.keys()]);
  const stray = [
    ...new Set([
      ...pathsFrom(wt, ["diff", "--name-only", "HEAD"]),
      ...pathsFrom(wt, ["ls-files", "--others", "--exclude-standard"]),
    ]),
  ].filter((p) => !allowed.has(p));
  if (stray.length) {
    return give(`it changed ${stray.join(", ")}, which this slice does not`);
  }
  // All of it: nothing outside `allowed` changed, and a pathspec naming a
  // file the slice deleted would stop the add.
  const add = gitWrite(["add", "-A"], wt);
  if (!add.ok) return give(`git add failed: ${add.out.trim()}`);
  // --no-verify: the gates run on this commit next, and a consumer's hook is
  // a session's check, not a land's.
  const commit = gitWrite(
    [
      "commit",
      "--no-verify",
      "-m",
      `chore: renumber ${clashes
        .map((c) => `${c.file} → ${c.to}`)
        .join(", ")} — ${baseBranch} took the number`,
    ],
    wt,
  );
  if (!commit.ok) return give(`git commit failed: ${commit.out.trim()}`);
  const dirty = pathsFrom(wt, ["status", "--porcelain"]);
  if (dirty.length)
    return give(`the worktree is not clean: ${dirty.join(", ")}`);
  const left = numberClashesIn(t.id);
  if (left.length) {
    return give(`${left.map((c) => c.file).join(", ")} still clashes`);
  }

  const path = saveReport(
    `renumber-${t.id}.md`,
    `ACCEPTED: ${clashes
      .map((c) => `${c.file} → ${c.to}`)
      .join(", ")}, committed. The gates run next.\n\n${
      out.trim() || "(the agent printed nothing)"
    }\n`,
    `# Renumbering — ${ref(t.id)} ${t.title}`,
  );
  console.log("     ✓ renamed and committed — the gates run next");
  console.log(`     transcript: ${path}`);
  resolvedByAgent.add(t.id);
  return true;
}

/**
 * One more round for the resolver when the gates are red right after its
 * resolution, or a renumbering: it is given the gate's output and the files
 * this branch changes, and its edit is committed as its own commit, so the
 * review reads the repair as what it is. The gates then run again, and a red
 * gate after the repair parks, as a red gate always did. Once per land: the
 * commit moves the head, and a retry rebases clean and is no resolution.
 *
 * WHY
 * ---
 * On consumer-b a resolver merged a generated inventory file by hand and
 * left its count one too high. The gate said so, in one line, and the slice
 * parked; the fix was one command, by a person, ten minutes later. Parking on
 * the first red gate threw away the one run that had the whole context.
 *
 * True only when the new commit is there and the tree is clean. Anything
 * else resets the branch to the resolution as the gates judged it.
 */
function repairResolution(t: Ticket, failure: string): boolean {
  const argvFor = agent.resolve;
  if (!argvFor) return false;
  const wt = worktreeFor(t.id);
  const head = run(["git", "rev-parse", "HEAD"], {
    cwd: wt,
    allowFail: true,
  }).out.trim();
  if (!head) return false;
  const editable = changedIn(wt, `${baseBranch}...HEAD`);

  console.log(
    `\n  the gates are red after the resolution — giving the resolver one round with their output …`,
  );

  let out = "";
  const give = (why: string): boolean => {
    run(["git", "reset", "--hard", head], { cwd: wt, allowFail: true });
    run(["git", "clean", "-fdq"], { cwd: wt, allowFail: true });
    const path = saveReport(
      `repair-${t.id}.md`,
      `REJECTED: ${why}\n\nTHE GATES SAID:\n${failure}\n\n${
        out.trim() || "(the agent printed nothing)"
      }\n`,
      `# Repair after red gates — ${ref(t.id)} ${t.title}`,
    );
    console.log(
      `     ✗ repair rejected — ${why}; the branch is as the gates judged it.`,
    );
    console.log(`     transcript: ${path}`);
    return false;
  };

  const argv = argvFor(argSafe(repairPrompt(t, editable, failure)), {
    commands: resolverCommands,
    ...atReviewEffort,
  });
  if (!argv) return give("the agent declined the headless run");
  out = runResolver(argv, wt).out;

  const allowed = new Set(editable);
  const touched = [
    ...new Set([
      ...pathsFrom(wt, ["diff", "--name-only", "HEAD"]),
      ...pathsFrom(wt, ["ls-files", "--others", "--exclude-standard"]),
    ]),
  ];
  const stray = touched.filter((p) => !allowed.has(p));
  if (stray.length) {
    return give(`it changed ${stray.join(", ")}, which this slice does not`);
  }
  const refused = irreconcilable(out);
  if (refused !== null) return give(`the resolver says: ${refused}`);
  if (touched.length === 0) return give("it changed nothing");
  const markers = withMarkers(wt, touched);
  if (markers.length) {
    return give(`conflict markers left in ${markers.join(", ")}`);
  }
  const add = gitWrite(["add", "-A"], wt);
  if (!add.ok) return give(`git add failed: ${add.out.trim()}`);
  const commit = gitWrite(
    [
      "commit",
      "--no-verify",
      "-m",
      `fix: the resolution — the gates said: ${firstLine(failure).slice(
        0,
        120,
      )}`,
    ],
    wt,
  );
  if (!commit.ok) return give(`git commit failed: ${commit.out.trim()}`);
  const dirty = pathsFrom(wt, ["status", "--porcelain"]);
  if (dirty.length) {
    return give(`the worktree is not clean: ${dirty.join(", ")}`);
  }

  const path = saveReport(
    `repair-${t.id}.md`,
    `ACCEPTED: ${touched.join(
      ", ",
    )} edited and committed. The gates run again.\n\nTHE GATES SAID:\n${failure}\n\n${
      out.trim() || "(the agent printed nothing)"
    }\n`,
    `# Repair after red gates — ${ref(t.id)} ${t.title}`,
  );
  console.log(
    `     ✓ repaired ${touched.join(", ")} and committed — the gates run again`,
  );
  console.log(`     transcript: ${path}`);
  return true;
}

/**
 * Why a ticket is not being retried, and what was true when it failed.
 *
 * THE BUG THIS EXISTS TO KILL. A land runs the gates and two `claude -p`
 * reviews. A spec review returning BLOCK failed the land, the ready marker
 * stayed on disk, and the next round tried the identical branch again — gates,
 * both reviews, same verdict, forever. A review verdict on an unchanged diff
 * cannot change, so the retry was not optimism, it was a paid loop. One run
 * burned about an hour of review calls on ticket #3 before anyone noticed.
 *
 * So a parked slice is retried only when something its failure depended on
 * has changed, and what that is depends on the kind of failure:
 *
 *  - its branch moved — every kind. Somebody committed a fix in the worktree.
 *  - the base branch moved — `gates` and `land` only, at most AUTO_RETRIES
 *    times per branch head. A lost fast-forward race and a flaky test fixed on
 *    the base both clear this way, and on consumer-a both had been worked
 *    around by rebasing a correct branch just to move it. Capped because every
 *    land moves the base, and a slice whose own code is red should not re-run
 *    the gates after each one.
 *  - the ticket body changed — `review` only. A BLOCK against a stale ticket
 *    is fixed on the tracker, not in the branch.
 *  - `azelf retry <id>` — every kind, through the `.slice-retry` marker.
 *
 * `rebase` gets no base trigger: each attempt can be a resolver run of up to
 * twenty minutes, against a conflict a moving base rarely removes.
 *
 * `ci` is a slice whose gates could not judge it: CI that never started
 * (`unavailable` in slice-gates.ts). No base trigger either. CI comes back
 * when a person fixes the account, not because a land moved the base, and
 * each retry would push and wait for the same answer. On consumer-b's Backend
 * #246 it was an account out of Actions minutes, read as red gates.
 *
 * `start` is the one that is not about a land: a slice whose session did not come
 * up (`noteStarts`), or whose prep failed (`prepFailed`). What un-parks it starts a
 * session again. No base trigger: a worktree the start failed in stays as it is when
 * the base moves, and a base that fails every prep holds the starts instead of
 * parking a ticket (`baseStale`).
 *
 * `unfinished` is not about a land either: a slice whose sessions left without
 * finishing (`noteUnfinished`). It comes back as `start` does. So does `crash`, a
 * slice whose agent crashed each time.
 */
type ParkKind =
  | "rebase"
  | "gates"
  | "review"
  | "land"
  | "ci"
  | "start"
  | "unfinished"
  | "crash";
/** Parked before there was anything to land: a retry starts a session. */
const startsAgain = (kind: ParkKind) =>
  kind === "start" || kind === "unfinished" || kind === "crash";
type Parked = {
  reason: string;
  kind: ParkKind;
  /** The slice branch's commit when it parked. */
  head: string;
  /**
   * The base-branch commit the branch was last tried against: its merge-base
   * when it parked. Not the base's head then, because a land that lost a
   * fast-forward race parks AFTER the other land moved the base, and the head
   * would already include the very move that should retry it.
   */
  base: string;
  /** `review` only: a hash of the ticket body the BLOCK was given against. */
  body?: string;
  /** Automatic retries on a base move, spent since the branch last moved. */
  autoRetries: number;
  /** The cap has been reported for this park, so it is not reported every round. */
  capNoted?: boolean;
};
const parked = new Map<TicketId, Parked>();

/** How many times a base move retries one `gates` or `land` park. */
const AUTO_RETRIES = 2;

/**
 * The automatic retries a retried ticket has already spent, handed from the
 * trigger to the `park` that follows it if the retry fails too. Not kept on
 * `Parked`, because a retry deletes that record. Counted per branch HEAD in
 * the author's sense: a retry's own rebase moves the branch as well, and
 * counting that as a new head would make the cap reset every time it bit.
 */
const retriesSpent = new Map<TicketId, number>();

/** The slice branch's current commit, or null if it cannot be read. */
function branchHead(id: TicketId): string | null {
  const { ok, out } = run(["git", "rev-parse", branchFor(id)], {
    allowFail: true,
  });
  return ok && out.trim() ? out.trim() : null;
}

/** The base branch's current commit, or null if it cannot be read. */
function baseHead(): string | null {
  const { ok, out } = run(["git", "rev-parse", baseBranch], {
    allowFail: true,
  });
  return ok && out.trim() ? out.trim() : null;
}

/** Where the slice branch meets the base branch, or null if it cannot be read. */
function mergeBase(id: TicketId): string | null {
  const { ok, out } = run(["git", "merge-base", baseBranch, branchFor(id)], {
    allowFail: true,
  });
  return ok && out.trim() ? out.trim() : null;
}

/**
 * A hash of the ticket body, or null when the tracker cannot say. Null never
 * reads as "changed": a tracker that errors every other call would otherwise
 * turn each error into a full retry, which is the paid loop again.
 */
function bodyHash(id: TicketId): string | null {
  try {
    // A correction is usually a comment, so it counts as an edit.
    const text = tracker.thread
      ? JSON.stringify(
          (({ body, comments }) => ({ body, comments }))(tracker.thread(id)),
        )
      : tracker.body(id);
    return createHash("sha256").update(text).digest("hex");
  } catch {
    return null;
  }
}

/** Written by `azelf retry <id>` into the slice's worktree; consumed by `isParked`. */
const RETRY_MARKER = ".slice-retry";
/** A ticket parked after its preps failed has no worktree to put one in. */
const retryMarker = (id: TicketId): string =>
  hasWorktree(id)
    ? join(worktreeFor(id), RETRY_MARKER)
    : join(commonDir(), `azelf-retry-${id}`);

/** What un-parked a ticket; `base` is the one trigger that changed nothing in the slice. */
type RetryWhy = "requested" | "moved" | "edited" | "base";

/**
 * Why a parked ticket should be retried now, with the automatic retries it
 * will have spent, or null if nothing it waits on has changed. Reads only:
 * the round's exit check asks too, and must not consume anything.
 */
function retryDue(
  id: TicketId,
  p: Parked,
): { line: string; spent: number; why: RetryWhy } | null {
  // Whoever moved the branch of one that did not start may have finished it too.
  const again = startsAgain(p.kind)
    ? "taking it up again"
    : "retrying the land";
  if (existsSync(retryMarker(id))) {
    return {
      line: relaunchRequested(id)
        ? `${ref(id)}: relaunch requested — opening a session.`
        : `${ref(id)}: retry requested — ${again}.`,
      spent: p.autoRetries,
      why: "requested",
    };
  }
  const head = branchHead(id);
  if (head && head !== p.head) {
    return {
      line: `${ref(id)} has moved since it was parked — ${again}.`,
      spent: 0,
      why: "moved",
    };
  }
  if (p.kind === "review" && p.body !== undefined) {
    const now = bodyHash(id);
    if (now !== null && now !== p.body) {
      return {
        line: `${ref(id)}: the ticket was edited since the BLOCK — retrying.`,
        spent: p.autoRetries,
        why: "edited",
      };
    }
  }
  if (
    (p.kind === "gates" || p.kind === "land") &&
    p.autoRetries < AUTO_RETRIES
  ) {
    const base = baseHead();
    if (base && base !== p.base) {
      return {
        line: `${baseBranch} moved since ${ref(
          id,
        )} was parked — retrying (automatic retry ${
          p.autoRetries + 1
        } of ${AUTO_RETRIES}).`,
        spent: p.autoRetries + 1,
        why: "base",
      };
    }
  }
  return null;
}

/**
 * Why each un-parked ticket was un-parked, and the branch head it had then,
 * for the land order. Kept until the ticket is tried again, which lands it or
 * parks it afresh: a ticket deferred one round is still the same retry the
 * next, until its branch moves.
 */
const retriedFor = new Map<TicketId, { why: RetryWhy; head: string }>();

/** What `landOrder` last said, until a land is tried: a wait asks it every round. */
let landOrderSaid = "";

/**
 * The order the round's lands go in, one per round. The order of the run's
 * list, which `azelf first` can change while it goes, except that a slice
 * retried ONLY because the base moved goes after everything else that is
 * ready: nothing in it changed, and what it is about to be rebased onto may
 * well be the slice behind it in line.
 *
 * On consumer-b a shared-budget guard parked three slices on one afternoon;
 * one author fixed theirs, the base moved, and the fixed one landed last,
 * after each of the others had spent an automatic retry failing the same
 * guard on the same budget — once with the fixed one's commits in it, which
 * would have passed. A branch that moved, a requested retry, an edited
 * ticket and a slice that was never parked all carry something new; only the
 * base-moved retry does not, so only it waits, one that was moved up included.
 * Across a restart there is no park state, and the order is the list's.
 */
function landOrder(ready: Ticket[]): Ticket[] {
  const deferred = (t: Ticket) => {
    const r = retriedFor.get(t.id);
    return r?.why === "base" && branchHead(t.id) === r.head;
  };
  const first = ready.filter((t) => !deferred(t));
  const last = ready.filter(deferred);
  if (first.length && last.length) {
    const line = `  ${ref((first[0] as Ticket).id)} first — ${last
      .map((t) => ref(t.id))
      .join(", ")} ${
      last.length === 1 ? "is" : "are"
    } retried only because ${baseBranch} moved`;
    if (line !== landOrderSaid) console.log(line);
    landOrderSaid = line;
  }
  return [...first, ...last];
}

/**
 * The first line of `.slice-interrupted` when `markForRelaunch` or
 * `restartCutOff` wrote it. The other writer puts a pid there. The old session's tab reads it too, to tell a
 * replacement from a crash: see "Closing the tab" in slice-session.sh.
 */
const RELAUNCH_MARK = "relaunch";
function relaunchRequested(id: TicketId): boolean {
  try {
    const text = readFileSync(
      join(worktreeFor(id), INTERRUPTED_MARKER),
      "utf8",
    );
    return text.split("\n")[0]?.trim() === RELAUNCH_MARK;
  } catch {
    return false;
  }
}

/**
 * Where a session sent back finds why its last land was refused, in its
 * worktree: the review's finding after a BLOCK, or what the red gate said.
 * slice-session.sh tells the two apart by the first line, RED_GATES_HEADING.
 */
const LAST_BLOCK_DIR = ".slice-reviews";
const LAST_BLOCK_FILE = "last-block.md";

/**
 * The last attempt in this slice's review file, when its spec section gave
 * the verdict BLOCK. Null for a PASS, for a review that could not run, and for
 * an answer with no verdict in it: `spec.failed` and "no parseable VERDICT"
 * leave no finding for a session to act on.
 */
function lastBlock(id: TicketId): string | null {
  let text: string;
  try {
    text = readFileSync(join(REVIEW_DIR, `ticket-${id}.md`), "utf8");
  } catch {
    return null;
  }
  const last = [...text.matchAll(/^## Attempt \d+/gm)].pop();
  if (last?.index === undefined) return null;
  const attempt = text.slice(last.index);
  const end = attempt.lastIndexOf("### Standards");
  const spec = end < 0 ? attempt : attempt.slice(0, end);
  return spec.match(/^VERDICT:\s*(PASS|BLOCK)\s*$/m)?.[1] === "BLOCK"
    ? attempt
    : null;
}

/**
 * How a gate report starts. slice-session.sh matches this text, written by hand
 * there, to tell the report from a review's finding: change both together.
 */
const RED_GATES_HEADING = "# Red gates";
/**
 * What the red gates of this slice's last land said, in the main checkout,
 * beside its review: `azelf relaunch` is another process and has to find it.
 * `tryLand` removes it when it starts and writes it when the gates are red, so
 * it is there only while red gates are what the last land stopped on.
 */
const gateReportPath = (id: TicketId) => join(REVIEW_DIR, `gates-${id}.md`);

/** Why this slice cannot be sent back to a session now, or null if it can. */
function relaunchRefusal(id: TicketId): string | null {
  const wt = worktreeFor(id);
  if (!hasWorktree(id)) return `no worktree at ${wt} — nothing to relaunch`;
  const held = holdOf(repoRoot, wt);
  if (held) {
    return `it is ${describeHold(held)} — ${releaseCommand(
      id,
      wt,
      held,
    )} first`;
  }
  const what = handWork(wt);
  if (what) {
    return `a ${what} is in progress in its worktree — finish or abort it first`;
  }
  const pid = liveSession(id);
  if (pid !== null) {
    return `a session is running in it (pid ${pid}) — tell that session, or end it first`;
  }
  if (hasLandRecord(id)) {
    return "it is pushed already, and only its land has to finish — azelf run finishes it";
  }
  return null;
}

/**
 * Sends a slice back to a session, through the path a crash takes: with
 * `.slice-interrupted` there, neither `awaitingLand` nor `autoFinished` takes
 * it, `runnable` does, and the ordinary prep rewrites `.slice-ticket.md`. On
 * consumer-b's Frontend #136 the review was right and the ticket was corrected,
 * and nothing could send the slice back but that marker made by hand, read out
 * of this source, and the new session got the ticket but not the finding.
 *
 * Red gates (`gateReportPath`) go before a BLOCK: that review is of an earlier
 * land, since a land that got as far as its review has no red gate.
 *
 * Beyond the crash path: what says "finished" goes, after the report in it is
 * kept for the land (slice-report.ts), the finding goes where the new session
 * finds it, and the old session is ended, because a session that
 * said done often still sits at its REPL, and its tab would stay. The marker is
 * written before the agent is ended, since that is what the tab reads.
 *
 * The finding is in the worktree rather than the main checkout's review file
 * because `.slice-reviews/` is in the exclude block `azelf init` writes, so it
 * is no dirty tree, and because the session reads this worktree.
 *
 * The pid is `.slice-ready-to-land`'s: `.slice-live` was deleted by slice-done.sh
 * (`relaunchRefusal` has refused one that is live, so one still there is stale).
 *
 * Returns what it did, for the line the caller prints.
 */
function markForRelaunch(id: TicketId): {
  /** Where the new session finds it, in its worktree. */
  finding: string | null;
  /**
   * The same in the main checkout, or null when there was nothing to pass on.
   * With this and no `finding`, git does not ignore the worktree's
   * `.slice-reviews/`, and a file there would make the slice dirty.
   */
  source: string | null;
  /** It is what the gates said, not a review's finding. */
  gates: boolean;
  /** After a BLOCK, the level of the next session, as a sentence; else empty. */
  effort: string;
  ended: number | null;
  stuck: boolean;
} {
  const wt = worktreeFor(id);
  const ready = join(wt, READY_MARKER);
  let pid = "";
  try {
    pid = readFileSync(ready, "utf8").split("\n")[0]?.trim() ?? "";
  } catch {
    // Not declared done: a parked slice that --auto read as finished.
  }

  const gates = existsSync(gateReportPath(id));
  const block = gates
    ? readFileSync(gateReportPath(id), "utf8")
    : lastBlock(id);
  const finding = join(wt, LAST_BLOCK_DIR, LAST_BLOCK_FILE);
  if (block && ignoredIn(wt, `${LAST_BLOCK_DIR}/${LAST_BLOCK_FILE}`)) {
    mkdirSync(join(wt, LAST_BLOCK_DIR), { recursive: true });
    writeFileSync(finding, block);
  } else {
    rmSync(finding, { force: true });
  }

  try {
    keepReports(wt, [READY_MARKER, FINISHED_MARKER]);
  } catch (e) {
    console.log(
      `  could not keep the report of ${ref(
        id,
      )}'s last session, so its ticket closes without it: ${errorLine(e)}`,
    );
  }
  const effort = block && !gates ? raiseEffort(id, block) : "";
  restartUnfinishedCount(wt);
  writeFileSync(join(wt, INTERRUPTED_MARKER), `${RELAUNCH_MARK}\n`);
  dropLandBase(id);
  rmSync(ready, { force: true });
  rmSync(join(wt, FINISHED_MARKER), { force: true });
  rmSync(join(wt, LIVE_MARKER), { force: true });

  const ended =
    /^[0-9]+$/.test(pid) && isSessionOf(id, Number(pid)) ? Number(pid) : null;
  const stuck = ended !== null && !endAgentUnder(ended);
  return {
    finding: existsSync(finding) ? finding : null,
    source: block
      ? gates
        ? gateReportPath(id)
        : join(REVIEW_DIR, `ticket-${id}.md`)
      : null,
    gates,
    effort,
    ended,
    stuck,
  };
}

/** The old session's fate, for the line after a relaunch. Empty when there was none. */
function endedSaid(r: { ended: number | null; stuck: boolean }): string {
  if (r.ended === null) return "";
  return r.stuck
    ? ` Could not end the agent under pid ${r.ended} — close that tab yourself.`
    : ` Ended the old session (pid ${r.ended}).`;
}

/**
 * Has this ticket been parked, with nothing it waits on changed since? A
 * ticket that is due a retry is un-parked here, which is what retries it.
 *
 * Under --auto, an edited ticket after a BLOCK that was a verdict goes back to
 * a session rather than to the reviewer: unchanged code against a changed ticket
 * is what cost #136 its second round. It runs once per edit, because the new
 * park reads the new body. A review that could not run has no finding, and
 * reviews again; so does a slice that cannot be sent back just now.
 */
function isParked(id: TicketId): boolean {
  const p = parked.get(id);
  const due = p ? retryDue(id, p) : null;
  // Consumed whether or not the ticket is parked: a request for a slice that
  // is not parked has nothing to retry, and left on disk it would un-park
  // that slice's next failure for nothing.
  rmSync(retryMarker(id), { force: true });
  if (!p) return false;
  if (due) {
    if (
      due.why === "edited" &&
      autoLand &&
      lastBlock(id) !== null &&
      relaunchRefusal(id) === null
    ) {
      const r = markForRelaunch(id);
      console.log(
        `  ${ref(
          id,
        )}: the ticket was edited since the BLOCK — sending it back to a session with the finding.${
          r.effort
        }${endedSaid(r)}`,
      );
    } else {
      console.log(`  ${due.line}`);
    }
    parked.delete(id);
    retriesSpent.set(id, due.spent);
    retriedFor.set(id, { why: due.why, head: branchHead(id) ?? "" });
    return false;
  }
  const base = baseHead();
  if (
    (p.kind === "gates" || p.kind === "land") &&
    p.autoRetries >= AUTO_RETRIES &&
    !p.capNoted &&
    base &&
    base !== p.base
  ) {
    p.capNoted = true;
    console.log(
      `  ${baseBranch} moved, and ${ref(
        id,
      )} has had its ${AUTO_RETRIES} automatic retries at this branch head — staying parked. azelf retry ${id} tries again.`,
    );
  }
  return true;
}

/**
 * Every way a parked slice comes back, for the line printed when it parks:
 * only the triggers that apply to its kind, and the base-branch one only while
 * it has retries left.
 */
function waysOut(id: TicketId, kind: ParkKind, spent: number): string {
  if (startsAgain(kind)) {
    // Without a branch there is nothing yet that could move.
    return `started again ${
      hasWorktree(id) ? "when its branch moves, or now " : ""
    }with: azelf retry ${id}`;
  }
  const when = ["when its branch moves"];
  if ((kind === "gates" || kind === "land") && spent < AUTO_RETRIES) {
    when.push(`when ${baseBranch} moves`);
  }
  // A BLOCK that was a verdict has a finding to take back to a session.
  const edit = kind === "review" && autoLand && lastBlock(id) !== null;
  if (kind === "review" && !edit) when.push("when the ticket is edited");
  // A second run cannot take the slice while this one owns it, so landing
  // without CI means this run stops and starts again with the flag.
  const retried = `retried ${when.join(", ")}, or now with: azelf retry ${id}${
    kind === "ci"
      ? " once CI runs again; to land it without CI, stop this run and start it again with --no-ci"
      : ""
  }`;
  if (kind === "gates" && existsSync(gateReportPath(id))) {
    return `${retried}; sent back to a session with: azelf relaunch ${id}`;
  }
  if (kind !== "review") return retried;
  return `${retried}; sent back to a session${
    edit ? " when the ticket is edited, or now" : ""
  } with: azelf relaunch ${id}`;
}

export type Escalation = "resolve" | "retry" | "force" | "park" | "quit";

/**
 * What to do about a slice that will not land.
 *
 * The dispatcher's whole promise is that you do not have to watch it, and the
 * moment that promise breaks is here: something needs a decision only you can
 * make. So it asks — once, with the reason on screen — rather than either
 * grinding on or silently giving up.
 *
 * Non-interactive runs park. That is the conservative branch: the worktree and
 * the branch are left exactly as they are, the run carries on with the other
 * slices, and the summary at the end names every parked ticket. Nothing is
 * lost and nothing is landed unreviewed.
 */
/**
 * After a resolver's refusal, what it collided with and what to do next. The
 * collision is a slice this run landed while this one was open, on a file the
 * rebase stopped on; a run that did not see that land says nothing about it.
 * The recipe is the hold: on consumer-a a hand re-port was aborted by another
 * session that read its rebase as a leftover.
 */
function reportRefusal(t: Ticket): string[] {
  const files = refusals.get(t.id);
  if (!files) return [];
  refusals.delete(t.id);
  const hits = (landedWhileOpen.get(t.id) ?? []).flatMap((other) => {
    const shared = sharedFiles(landedFiles.get(other) ?? [], files);
    return shared.length
      ? [`${ref(other)}, which landed ${shared.join(", ")}`]
      : [];
  });
  return [
    ...(hits.length
      ? [`it collides with ${hits.join("; and ")} while ${ref(t.id)} was open`]
      : []),
    `to re-port it by hand: azelf hold ${t.id}, rebase it onto ${baseBranch} in its worktree and commit, then azelf release ${t.id} — the moved branch retries the land`,
  ];
}

function askAboutBlocked(
  t: Ticket,
  reason: string,
  ways: string,
  conflicted?: string[],
): Escalation {
  console.log(`
  ✗ ${ref(t.id)} did not land — ${reason}`);
  console.log(`     worktree: ${worktreeFor(t.id)}`);
  for (const line of reportRefusal(t)) console.log(`     ${line}`);
  // Only a rebase conflict passes a file list, and only a rebase conflict is
  // something an agent can be asked to resolve — so this one value answers both
  // "what conflicted" and "is [a] on the menu".
  if (conflicted?.length) {
    console.log(`     conflict: ${conflicted.join("  ")}`);
  }
  if (assumeYes || !process.stdin.isTTY) {
    console.log(`     parked (non-interactive) — ${ways}`);
    // Only where the flag would have done something: a conflict, a resolver,
    // and no attempt made yet (a failed attempt passes no file list).
    if (conflicted?.length && agent.resolve && autoResolve && !resolveUnasked) {
      console.log("     --auto-resolve lets the agent resolve it.");
    }
    return "park";
  }
  const canResolve = Boolean(
    conflicted?.length && agent.resolve && autoResolve,
  );
  console.log(
    `     ${
      canResolve ? "[a] let an agent resolve it   " : ""
    }[r] retry now   [f] land anyway   [p] park it   [q] stop the run`,
  );
  const answer = (
    ask(`     what now? [${canResolve ? "a/" : ""}r/f/p/q]`) ?? ""
  )
    .trim()
    .toLowerCase();
  if (canResolve && answer.startsWith("a")) return "resolve";
  if (answer.startsWith("r")) return "retry";
  if (answer.startsWith("f")) return "force";
  if (answer.startsWith("q")) return "quit";
  console.log(`     parked — ${ways}`);
  return "park";
}

/** Set by the escalation prompt; the round loop checks it and stops cleanly. */
let stopRequested = false;

/**
 * A land that went through and left the base in need of a person: its
 * `afterLand` failed (slice-land.sh's exit 3), or its CI on the base came
 * back red (`afterLandCi`). The round loop stops on it before landing
 * anything else, because a next land would go on top. The first one is kept.
 */
type BaseFailure = { id: TicketId; why: string };
let baseFailed: BaseFailure | null = null;

/** slice-land.sh's exit 3, for `baseFailed`. */
function afterLandFailed(id: TicketId): void {
  baseFailed ??= {
    id,
    why: `${ref(id)} landed, and afterLand failed after it`,
  };
}

/**
 * A land whose CI on the base is still being read (`afterLandCi`). Kept after
 * it is done, in landing order, because a run cancelled by a newer push is
 * judged by the next land's watch.
 */
type CiWatch = {
  id: TicketId;
  /** The base's head right after the land. */
  sha: string;
  /** When a workflow with no verdict yet counts as not checked. */
  deadline: number;
  /** Each workflow that has its answer, with the word for it. */
  settled: Map<string, string>;
  /** The progress line last printed, so that only a change is printed. */
  said: string;
  /** What gh said the last time it could not list the runs. */
  lastError: string[] | null;
  done: boolean;
};
const ciWatches: CiWatch[] = [];

/** After a land: read its CI on the base from the next round on. */
function watchCiAfter(id: TicketId, sha: string | null): void {
  if (!config.afterLandCi || noCi || !ciRepo || !sha) return;
  ciWatches.push({
    id,
    sha,
    deadline: Date.now() + ciDeadlineMinutes * 60_000,
    settled: new Map(),
    said: "",
    lastError: null,
    done: false,
  });
}

const WITHOUT_CI = "landed-without-ci.md";
/** The slices this run landed without a CI verdict, for its last word. */
const landedWithoutCi: TicketId[] = [];

/**
 * One line in `.slice-reviews/landed-without-ci.md` for a land that reached
 * the base with no CI verdict: when, which slice, the base's head after it,
 * what did not run, and why. In the main checkout, whose `.slice-reviews/`
 * outlives the worktrees and is in the exclude block `azelf init` writes.
 * Append-only, and its first paragraph says what clears it, because the file
 * is read later by someone who did not see the run. A failed write is said
 * and is all: the land stands either way.
 */
function noteWithoutCi(
  id: TicketId,
  sha: string | null,
  what: string,
  why: string,
): void {
  const path = join(REVIEW_DIR, WITHOUT_CI);
  const at = sha ? `${baseBranch} at ${sha.slice(0, 7)}` : baseBranch;
  const line = `- ${stamp(Date.now())} · ${ref(
    id,
  )} · ${at} · not run: ${what} (${why})\n`;
  try {
    mkdirSync(REVIEW_DIR, { recursive: true });
    if (!existsSync(path)) {
      writeFileSync(
        path,
        `# Landed without a CI verdict

Each line is a land that reached \`${baseBranch}\` without the CI verdict azelf was
set to wait for: under \`azelf run --no-ci\`, or with a CI run that did not start.
A green CI run on a commit of \`${baseBranch}\` covers every land that commit
contains, so one green run on \`${baseBranch}\`'s head, started after the last line
here, covers them all. To start one by hand:
\`gh workflow run <workflow> --ref ${baseBranch}\`.

`,
      );
    }
    appendFileSync(path, line);
  } catch (e) {
    console.log(
      `  could not note ${ref(id)} in .slice-reviews/${WITHOUT_CI}: ${errorLine(
        e,
      )}`,
    );
  }
  if (!landedWithoutCi.includes(id)) landedWithoutCi.push(id);
  console.log(
    `  ${ref(
      id,
    )} landed without ${what} (${why}) — noted in .slice-reviews/${WITHOUT_CI}`,
  );
}

/** Resolver passes one land attempt gets when the base moves under it. */
const RESOLVE_PASSES = 2;

const INSTALL_SCRIPT = fileURLToPath(
  new URL("./slice-install-run.ts", import.meta.url),
);

/**
 * In a worktree's own git dir: the base commit the worktree was last installed
 * and refreshed against. Git shows no file there, and removes it with the
 * worktree, so it needs no exclude pattern. slice-session.sh writes the first
 * one, under the same name.
 */
const BASE_RECORD = "azelf-base";

/**
 * The commit in a worktree's record, or null when there is none, or none that
 * git still has: a base that was rewritten can leave a record of a commit
 * nothing keeps.
 */
function recordedBase(id: TicketId): string | null {
  const wt = worktreeFor(id);
  let sha: string;
  try {
    sha = readFileSync(gitPath(wt, BASE_RECORD), "utf8").trim();
  } catch {
    return null;
  }
  return isCommit(wt, sha) ? sha : null;
}

const isCommit = (wt: string, sha: string): boolean =>
  /^[0-9a-f]{40,64}$/.test(sha) &&
  run(["git", "cat-file", "-e", `${sha}^{commit}`], {
    cwd: wt,
    allowFail: true,
  }).ok;

function recordBase(id: TicketId, sha: string): void {
  try {
    writeFileSync(gitPath(worktreeFor(id), BASE_RECORD), `${sha}\n`);
  } catch (e) {
    console.log(
      `  could not record what ${ref(
        id,
      )}'s worktree is installed against: ${errorLine(e)}`,
    );
  }
}

/**
 * In a worktree's own git dir, two lines: the base commit the slice was on before
 * the first rebase a land made since it was marked done, and the one it was on
 * after the last. slice-done.sh deletes it, under the same name.
 *
 * On disk because a land can end after its rebase: stopped in the gates, or
 * parked on an install that failed. The next one finds the branch on the base
 * already, and red gates there parked with nothing to say what had come in,
 * where a land that was not interrupted sends the slice back to a session.
 *
 * The second line is how a rebase by hand is told from the land's: the branch is
 * then on another commit, and the record says nothing about it any more.
 */
const LAND_BASE_RECORD = "azelf-land-base";

/** The base the lands of this slice started from: the record's, or today's. */
function baseBeforeLands(id: TicketId): string | null {
  const wt = worktreeFor(id);
  const now = mergeBase(id);
  let text: string;
  try {
    text = readFileSync(gitPath(wt, LAND_BASE_RECORD), "utf8");
  } catch {
    return now;
  }
  const [from = "", to = ""] = text.split("\n");
  return to === now && isCommit(wt, from) ? from : now;
}

/** After a rebase without a conflict; nothing to note when the base is the same. */
function recordLandBase(id: TicketId, from: string | null): void {
  const now = mergeBase(id);
  if (!from || !now || from === now) return;
  try {
    writeFileSync(
      gitPath(worktreeFor(id), LAND_BASE_RECORD),
      `${from}\n${now}\n`,
    );
  } catch (e) {
    console.log(
      `  could not record the base ${ref(
        id,
      )} was on before its rebase: ${errorLine(e)}`,
    );
  }
}

/** A resolution is not a clean rebase: its red gates go to the resolver. */
const dropLandBase = (id: TicketId): void =>
  rmSync(gitPath(worktreeFor(id), LAND_BASE_RECORD), { force: true });

/**
 * The base commit a slice sits on, whichever of the local base and origin's it
 * was cut from or rebased onto: a prep cuts from origin's when the local one is
 * behind, and `slice-done.sh` names that one for a rebase. `mergeBase` knows the
 * local base only, and would answer with an older commit there.
 */
function sitsOn(id: TicketId): string | null {
  const origin = `refs/remotes/origin/${baseBranch}`;
  const { ok, out } = run(
    ["git", "merge-base", branchFor(id), baseBranch, origin],
    { allowFail: true },
  );
  // No origin, or nothing fetched from it.
  return ok && out.trim() ? out.trim() : mergeBase(id);
}

/** Who runs `catchUp`: it decides who commits, and how a failure ends. */
type CatchUpBy = "land" | "session";

/**
 * Install and refresh a worktree for what the base brought since `since`: the
 * install step when a manifest or lockfile came in, then each `refresh` step
 * whose `when` matches. The land runs it between the rebase and the gates, and
 * `azelf refresh` in a session after a rebase of its own.
 *
 * Without it the worktree has the dependencies of the base it was prepped on,
 * and the typecheck parks the slice for an error that is not in it (consumer-a,
 * 2026-10-08: two slices, after a bump of this package). Only what the BASE
 * moved counts: the slice's own manifest changes were installed by its session.
 *
 * `since` is the worktree's record and not the merge base before the land's
 * rebase. A session that rebased its own slice has moved that one already, so
 * the land saw no move and ran the gates in a stale worktree. Null runs every
 * step: only `azelf refresh` passes it, where there is no record to say what is
 * stale.
 *
 * The record moves once everything has run, so a step that failed is due again
 * at the next try, in another run too, with those that ran before it.
 */
function catchUp(
  id: TicketId,
  since: string | null,
  by: CatchUpBy,
): { ran: string[] } | { failed: string } {
  const now = sitsOn(id);
  if (!now || now === since) return { ran: [] };
  // A worktree prepped before there was a record, whose first step may fail.
  if (since && !recordedBase(id)) recordBase(id, since);
  const brought = since
    ? run(["git", "diff", "--name-only", since, now], { allowFail: true })
        .out.split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
    : null;
  const ran: string[] = [];

  const installed = reinstall(id, brought, by);
  if ("failed" in installed) return installed;
  ran.push(...installed.ran);
  const refreshed = refresh(id, brought, by);
  if ("failed" in refreshed) return refreshed;
  ran.push(...refreshed.ran);

  recordBase(id, now);
  return { ran };
}

/**
 * One install in `dir`, under `installTimeoutMinutes`; `INSTALL_TIMED_OUT` when
 * that ended it. Not tried twice, as the prep does: what asked can be run again.
 */
const installOnce = (
  dir: string,
  argv: string[],
  opts: { inherit?: boolean } = {},
) =>
  run(
    [
      process.execPath,
      INSTALL_SCRIPT,
      dir,
      String(installTimeoutMinutes),
      "1",
      ...argv,
    ],
    { ...opts, cwd: ownRoot, allowFail: true },
  );

const isManifest = (file: string): boolean => basename(file) === "package.json";

/**
 * When `argv` is bun's frozen install and refuses the lockfile in the slice's
 * worktree: which lockfile, what bun said, and the install that writes none. Asked
 * as a dry run, which writes nothing, as slice-session.sh asks. Null for a lockfile
 * that matches, and for a dry run that failed over anything else.
 */
function staleLockfile(
  id: TicketId,
  argv: string[],
): { lockfile: string; unsaved: string[]; out: string } | null {
  const wt = worktreeFor(id);
  const bun = frozenBun(argv, wt);
  if (!bun) return null;
  const { ok, out } = installOnce(wt, [...argv, "--dry-run"]);
  return !ok && saysLockfileIsStale(out) ? { ...bun, out } : null;
}

/** How the message of a failed step ends: what the reader runs next. */
const thenAgain = (id: TicketId, by: CatchUpBy): string =>
  by === "land"
    ? `azelf retry ${id}`
    : `run ${sessionScript(worktreeFor(id), "slice-refresh.sh")} again`;

/** Why a step runs when there is no record to say what the base brought. */
const NO_RECORD = "nothing says what this worktree was last installed against";

/** `catchUp`'s install step. */
function reinstall(
  id: TicketId,
  brought: string[] | null,
  by: CatchUpBy,
): { ran: string[] } | { failed: string } {
  const names = [
    ...new Set((brought ?? []).map((f) => f.split("/").pop() ?? f)),
  ].filter((f) => INSTALL_MANIFESTS.has(f));
  if (brought && names.length === 0) return { ran: [] };
  const why = brought
    ? `the rebase brought a new ${names.join(", ")}`
    : NO_RECORD;
  // The config, else the lockfile in the worktree as the rebase left it. Frozen
  // where the manager has a frozen form: the lockfile on the base is what was
  // reviewed, and an install that rewrote it would dirty the worktree the gates
  // are about to judge. `[]` is "nothing to install", and nothing is owed.
  const install = installFor(config.install, worktreeFor(id), "reinstall");
  if (install.argv.length === 0) {
    console.log(`  ${ref(id)}: ${why} — no install step (${install.why})`);
    return { ran: [] };
  }
  const name = installName(install.argv);
  console.log(
    `  ${ref(id)}: ${why} — reinstalling in its worktree (${name}) …`,
  );
  const { ok, out, status } = installOnce(worktreeFor(id), install.argv);
  if (ok) return { ran: [name] };
  // The base is broken, and this slice did not do it: it is installed without
  // the lockfile being touched, so that it can go on. What it lands is its own.
  const stale = status === 1 ? staleLockfile(id, install.argv) : null;
  const own = worktreeChanges(id);
  if (stale && !own.some(isManifest) && !own.includes(stale.lockfile)) {
    const unsaved = installName(stale.unsaved);
    console.log(
      `     ${stale.lockfile} does not match package.json on ${baseBranch}, and this slice changed neither — installing with ${unsaved}, which leaves ${stale.lockfile} as it is`,
    );
    if (installOnce(worktreeFor(id), stale.unsaved).ok) {
      return { ran: [unsaved] };
    }
  }
  for (const line of out.split("\n").slice(-8)) {
    console.log(`     ${line}`);
  }
  return {
    failed:
      status === INSTALL_TIMED_OUT
        ? `${name} was stopped after the rebase: still running after ${minutesText(
            installTimeoutMinutes,
          )} (installTimeoutMinutes) — run ${name} in the worktree, and ${thenAgain(
            id,
            by,
          )}`
        : `${name} failed after the rebase (the lockfile may not match package.json) — run ${name} in the worktree, commit the lockfile if it changed, and ${thenAgain(
            id,
            by,
          )}`,
  };
}

/**
 * `catchUp`'s `refresh` steps. The land commits what they changed, because the
 * gates judge the tree next. A session commits it itself: it may have work of
 * its own in the tree, which must not go into that commit.
 */
function refresh(
  id: TicketId,
  brought: string[] | null,
  by: CatchUpBy,
): { ran: string[] } | { failed: string } {
  const due = (config.refresh ?? []).flatMap((s) => {
    const matched = brought?.filter(ignores(s.when));
    if (matched?.length === 0) return [];
    return [
      {
        run: s.run,
        name: s.name ?? s.run.join(" "),
        why: matched ? `the rebase brought ${matched.join(", ")}` : NO_RECORD,
      },
    ];
  });
  if (due.length === 0) return { ran: [] };
  const wt = worktreeFor(id);
  for (const s of due) {
    console.log(`  ${ref(id)}: ${s.why} — refreshing: ${s.name} …`);
    const { ok, out } = run(s.run, { cwd: wt, allowFail: true });
    if (!ok) {
      for (const line of out.split("\n").slice(-8)) {
        console.log(`     ${line}`);
      }
      return {
        failed: `refresh step \`${
          s.name
        }\` failed after the rebase — run it in the worktree, commit what it changes, and ${thenAgain(
          id,
          by,
        )}`,
      };
    }
  }
  const ran = due.map((s) => s.name);
  if (by === "session") return { ran };
  const changed = pathsFrom(wt, ["status", "--porcelain"]);
  if (changed.length === 0) {
    console.log(`     ✓ refreshed — nothing to commit`);
    return { ran };
  }
  const names = ran.join(", ");
  const add = gitWrite(["add", "-A"], wt);
  if (!add.ok) {
    return { failed: `git add failed after the refresh: ${add.out.trim()}` };
  }
  // --no-verify, as a renumbering: the gates run on this commit next.
  const commit = gitWrite(
    [
      "commit",
      "--no-verify",
      "-m",
      `chore: refresh after the rebase — ${names}`,
    ],
    wt,
  );
  if (!commit.ok) {
    return {
      failed: `git commit failed after the refresh: ${commit.out.trim()}`,
    };
  }
  console.log(
    `     ✓ refreshed: committed ${pathsFrom(wt, [
      "diff",
      "--name-only",
      "HEAD~1",
      "HEAD",
    ]).join(", ")} (${names})`,
  );
  return { ran };
}

/**
 * After a land's install or refresh step failed: the tree back as it was before
 * the steps. `tryLand` runs them on a clean tree only, so what is there now is
 * theirs, and left there it would make every later land refuse the slice as
 * dirty. Nothing is lost by it: the steps are due again at the next land.
 *
 * Kept in a commit first, because someone may have written a file while a step
 * ran. `git stash create` names the commit and leaves the stash list alone, which
 * all worktrees share. When git cannot, the tree stays as it is, and the next
 * land says that it is dirty.
 */
function takeOutLeftovers(id: TicketId): void {
  if (!worktreeDirty(id)) return;
  const wt = worktreeFor(id);
  // Added, so that new files are in the commit, and go with the reset.
  const add = gitWrite(["add", "-A"], wt);
  const kept = add.ok
    ? gitWrite(["stash", "create", `azelf: left by a failed step in ${id}`], wt)
    : add;
  // The first line: a warning of git's comes after it.
  const sha = kept.out.split("\n")[0]?.trim() ?? "";
  const reset =
    kept.ok && isCommit(wt, sha)
      ? gitWrite(["reset", "-q", "--hard", "HEAD"], wt)
      : { ...kept, ok: false };
  console.log(
    reset.ok
      ? `     what it left in the worktree is taken out again, and kept: git stash show -p ${sha}`
      : `     could not take out what it left in the worktree (${reset.out.trim()}) — commit or revert it before the next land`,
  );
}

/** Times one `tryLand` rebases again when the base moved before it could land. */
const LAND_RACES = 2;

/** `slice-land.sh`'s exit for a base that moved: rebase, and try again. */
const LAND_DIVERGED = 75;

/** `slice-land.sh`'s exit for a land that went through and whose `afterLand` failed. */
const LAND_AFTER_FAILED = 3;

/** Why a land refuses a worktree with uncommitted changes in it. */
const DIRTY_WORKTREE =
  "worktree is dirty (someone kept working after marking it done)";

/** Uncommitted changes in the slice's worktree, tracked or not. */
function worktreeDirty(n: TicketId): boolean {
  return (
    run(["git", "status", "--porcelain"], {
      cwd: worktreeFor(n),
      allowFail: true,
    }).out.trim() !== ""
  );
}

/**
 * The files the slice's worktree changes against the base, from the merge
 * base, as the gates see them. Not `changedFiles`: that one is cached by
 * branch head for the poll loop, and this is asked right after a rebase.
 */
function worktreeChanges(n: TicketId): string[] {
  return run(["git", "diff", "--name-only", `${baseBranch}...HEAD`], {
    cwd: worktreeFor(n),
    allowFail: true,
  })
    .out.split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * The files the base changed between two of its commits that this slice
 * changes too. None means the slice's diff is the same on both, byte for
 * byte. `--no-renames` on both sides, so a rename counts as both of its paths.
 */
function baseTouched(id: TicketId, from: string, to: string): string[] {
  const names = (range: string) =>
    run(["git", "diff", "--no-renames", "--name-only", range], {
      allowFail: true,
    })
      .out.split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  // Not `sharedFiles`: what the overlap report ignores still changes the diff.
  const mine = new Set(names(`${baseBranch}...${branchFor(id)}`));
  return names(`${from}..${to}`).filter((f) => mine.has(f));
}

/** Slices this run sent back to a session for red gates: once each. */
const sentBackRed = new Set<TicketId>();

/** The throwaway worktree a red gate is run in on the base alone. */
const baseGateDir = (id: TicketId) => `${worktreeFor(id)}-gate-on-base`;

type OnBase =
  | { verdict: "green" | "red" }
  | { verdict: "unknown"; why: string };

/**
 * How a gate that is red on a slice does on the base alone, in a throwaway
 * checkout of `sha` installed like a prep (as `azelf on-base` does).
 *
 * "unknown" is every answer that is not the gate's own: the checkout or its
 * install failed, the gate judges a pushed commit, its command could not be
 * started or was killed, or it ran no command there. The last is a gate over
 * the changed files when the base has none of them: it passes for nothing.
 */
function gateOnBase(
  id: TicketId,
  gate: Gate,
  sha: string,
  changed: string[],
): OnBase {
  const unknown = (why: string): OnBase => ({ verdict: "unknown", why });
  if (gate.landOnly) return unknown("it judges a pushed commit");
  const dir = baseGateDir(id);
  let ran = 0;
  let unrunnable = false;
  // Runs whatever the diff is, and its commands are watched. `runGates` asks git
  // for the tree's state itself, and that must not count as the gate's.
  const watched: Gate = {
    ...gate,
    when: undefined,
    run: (ctx) =>
      gate.run({
        ...ctx,
        exec: (cmd, cwd) => {
          const r = run(cmd, { cwd, allowFail: true, inOrder: true });
          ran += 1;
          if (r.status === null || r.status === 126 || r.status === 127) {
            unrunnable = true;
          }
          return r;
        },
      }),
  };
  takeGatesLock(id);
  try {
    const unmade = throwawayCheckout(dir, sha, "install");
    if (unmade) return unknown(unmade);
    const result = runGates([watched], {
      worktree: dir,
      baselineDir: repoRoot,
      changedFiles: changed,
      exec: (cmd, cwd) => run(cmd, { cwd, allowFail: true, inOrder: true }),
      log: (line) => console.log(`    ${line}`),
      onGateEnd: (end) => console.log(`    on ${baseBranch}: ${gateLine(end)}`),
      // An install may leave a file git does not ignore. It is not the gate's.
      dirtyOk: true,
    });
    if (result.ok) {
      return ran ? { verdict: "green" } : unknown("it ran no command there");
    }
    if (unrunnable) return unknown("its command could not be run there");
    if (result.unavailable || result.failures[0]?.gate !== gate.name) {
      return unknown(result.why);
    }
    return { verdict: "red" };
  } catch (e) {
    return unknown(errorLine(e));
  } finally {
    removeThrowaway(dir);
    release(gatesLock(), process.pid);
  }
}

/**
 * What the red gates said, for the session that gets this slice next: kept in
 * `gateReportPath`, and put into the worktree by `markForRelaunch`. The gate's
 * whole output, not a pointer to `last-gate.log`, which that session overwrites
 * with its first gate run. `cameIn` is the base before and after the clean
 * rebases of its lands since it was marked done, or null when there was none.
 */
function saveGateReport(
  t: Ticket,
  cameIn: { from: string; to: string } | null,
  onBase?: OnBase,
): void {
  const red = redGates.get(t.id);
  if (!red?.length) return;
  const parts = [`${RED_GATES_HEADING} — ${ref(t.id)} ${t.title}`];
  const names = red.map((f) => gateLabel(f.gate)).join(", ");
  parts.push(
    `The last land of this slice stopped on ${names}. The branch is on ${baseBranch} at ${(
      mergeBase(t.id) ?? ""
    ).slice(0, 12)}.`,
  );
  if (onBase?.verdict === "green") {
    parts.push(
      `On ${baseBranch} alone, without this slice, the gate is green: it is red only with the two together.`,
    );
  } else if (onBase?.verdict === "red") {
    parts.push(
      `On ${baseBranch} alone, without this slice, the gate is red too.`,
    );
  }
  if (cameIn) {
    const range = `${cameIn.from.slice(0, 12)}..${cameIn.to.slice(0, 12)}`;
    const shared = baseTouched(t.id, cameIn.from, cameIn.to);
    const commits = shared.length
      ? run(
          [
            "git",
            "--literal-pathspecs",
            "log",
            "--no-merges",
            "--name-only",
            "--format=- %h %s",
            `${cameIn.from}..${cameIn.to}`,
            "--",
            ...shared,
          ],
          { allowFail: true },
        )
          .out.split("\n")
          .filter((l) => l.trim())
          .map((l) => (l.startsWith("- ") ? l : `    ${l}`))
          .join("\n")
      : "";
    parts.push(
      `## What the rebase brought in\n\nThe land rebased this slice without a conflict. All of what came in: \`git log ${range}\`.\n\n${
        commits
          ? `Commits in it that change files this slice changes too:\n\n${commits}`
          : "None of it changes a file this slice changes."
      }`,
    );
  }
  for (const f of red) {
    parts.push(
      `## What ${gateLabel(f.gate)} said\n\n${f.why}\n\n${
        (f.output ?? (f.detail ?? []).join("\n")).trimEnd() || "(no output)"
      }`,
    );
  }
  saveReport(`gates-${t.id}.md`, `${parts.join("\n\n")}\n`);
}

/**
 * Red gates on a slice whose rebase had no conflict: sent back to a session, or
 * the reason to park with.
 *
 * Two slices can break each other without a conflict in git. On consumer-b
 * one added an entry to a list a guard test checks, the next had made that
 * entry obsolete, and one dead line kept the second parked until a person
 * looked. A session can do that, and it is the slice's to do when the gate is
 * red only with the two together. So, under --auto, once per slice and run,
 * when its session had declared it done, a land has moved it onto a newer base
 * since (`from` is the one before: `baseBeforeLands`), and the same gate is
 * green on that base alone.
 *
 * Everything that costs nothing to ask comes first: the run on the base pays
 * for an install and the gate.
 */
function redAfterRebase(
  t: Ticket,
  from: string | null,
  changed: string[],
): { sentBack: true } | { sentBack: false; reason: string } {
  const to = mergeBase(t.id);
  const cameIn = from && to && from !== to ? { from, to } : null;
  const parks = (onBase?: OnBase, more = "") => {
    saveGateReport(t, cameIn, onBase);
    return { sentBack: false, reason: `the gates are red${more}` } as const;
  };
  const red = redGates.get(t.id)?.[0];
  const gate = config.gates.find((g) => g.name === red?.gate);
  if (
    !autoLand ||
    !gate ||
    !cameIn ||
    !isReadyToLand(t.id) ||
    // A gate that wrote to the tree: what is in it now is nobody's work.
    worktreeDirty(t.id) ||
    // Ctrl-C reaches the gate too, and one that died of it judged nothing.
    stoppedBy
  ) {
    return parks();
  }
  const label = gateLabel(gate.name);
  if (sentBackRed.has(t.id)) {
    console.log(
      `  ${ref(t.id)} was sent back to a session for red gates once already`,
    );
    return parks();
  }
  const stays = (why: string) =>
    console.log(`  ${ref(t.id)} is not sent back to a session — ${why}`);
  if (!ignoredIn(worktreeFor(t.id), `${LAST_BLOCK_DIR}/${LAST_BLOCK_FILE}`)) {
    stays(
      `git does not ignore ${LAST_BLOCK_DIR}/ in its worktree, so the gate's output cannot go there: run azelf init in the main checkout`,
    );
    return parks();
  }

  console.log(
    `  red after a rebase without a conflict — running ${label} on ${baseBranch} alone (${cameIn.to.slice(
      0,
      7,
    )}) …`,
  );
  const onBase = gateOnBase(t.id, gate, cameIn.to, changed);
  if (stoppedBy) return parks();
  if (onBase.verdict === "red") {
    return parks(onBase, ` — ${label} is also red on ${baseBranch}`);
  }
  if (onBase.verdict === "unknown") {
    stays(`${label} could not be judged on ${baseBranch}: ${onBase.why}`);
    return parks(onBase);
  }
  // Asked last: the run on the base takes minutes, and a person may have taken
  // the worktree meanwhile.
  const refused = relaunchRefusal(t.id);
  if (refused) {
    stays(refused);
    return parks(onBase);
  }
  saveGateReport(t, cameIn, onBase);
  const r = markForRelaunch(t.id);
  sentBackRed.add(t.id);
  retriesSpent.delete(t.id);
  console.log(
    `  ↩ ${ref(
      t.id,
    )} goes back to a session, once: ${label} is red after the rebase and green on ${baseBranch} alone. Its output is in ${
      r.finding
    }.${endedSaid(r)}`,
  );
  return { sentBack: true };
}

/**
 * Does this slice change a package.json and leave bun's lockfile behind? Printed,
 * and noted as a red gate, when it does.
 *
 * Its own gates are green then: `node_modules` still has what was there. Once it
 * has landed, no worktree can be cut from the base any more, because a prep installs
 * with the frozen form. On 2026-12-29 one slice took a dependency out and ran no
 * install, and nothing after it could start.
 *
 * Not with an `install` in the config, which is used as given, nor for another
 * package manager.
 */
function lockfileRed(id: TicketId, changed: string[]): string | null {
  if (config.install || !changed.some(isManifest)) return null;
  const { argv } = installFor(undefined, worktreeFor(id), "reinstall");
  const stale = staleLockfile(id, argv);
  if (!stale) return null;
  const { lockfile, out } = stale;
  const why = `${lockfile} does not match package.json — run 'bun install' in the slice's worktree and commit ${lockfile}`;
  const gate = installName([...argv, "--dry-run"]);
  redGates.set(id, [{ gate, why, output: out }]);
  console.log(`  ✗ ${ref(id)} not landed — ${why}`);
  for (const line of out.split("\n")) console.log(`      ${line}`);
  return why;
}

/** Slices this run sent back to a session for their lockfile: once each. */
const sentBackLockfile = new Set<TicketId>();

/**
 * After `lockfileRed`, under --auto: back to a session, once per slice and run,
 * with what bun said. Nothing is run on the base, as `redAfterRebase` does: what is
 * wrong is in the slice, and its session can repair it whoever broke it. False when
 * it stays, and then the caller parks it.
 */
function lockfileToSession(t: Ticket, from: string | null): boolean {
  const to = mergeBase(t.id);
  saveGateReport(t, from && to && from !== to ? { from, to } : null);
  if (!autoLand || stoppedBy) return false;
  const why = sentBackLockfile.has(t.id)
    ? "it was sent back for its lockfile once already"
    : ignoredIn(worktreeFor(t.id), `${LAST_BLOCK_DIR}/${LAST_BLOCK_FILE}`)
      ? relaunchRefusal(t.id)
      : `git does not ignore ${LAST_BLOCK_DIR}/ in its worktree, so what bun said cannot go there: run azelf init in the main checkout`;
  if (why) {
    console.log(`  ${ref(t.id)} is not sent back to a session — ${why}`);
    return false;
  }
  const r = markForRelaunch(t.id);
  sentBackLockfile.add(t.id);
  retriesSpent.delete(t.id);
  console.log(
    `  ↩ ${ref(
      t.id,
    )} goes back to a session, once, to bring its lockfile up to date. What bun said is in ${
      r.finding
    }.${endedSaid(r)}`,
  );
  return true;
}

/**
 * How far a land had come when it needed a gate slot again and there was none: it
 * had given its own back for the resolver or for CI, or the base had moved under
 * it. The land ends there, and in the round that gets a slot it goes on from
 * here. Started afresh, a resolution with red gates would not get its one repair,
 * and a review that passed would be paid for twice.
 */
type LandSoFar = {
  /** The branch then. When it has moved, this is another land. */
  head: string;
  force: boolean;
  races: number;
  reviewedOn: string | null;
  resolved: boolean;
  repaired: boolean;
};
const landsSoFar = new Map<TicketId, LandSoFar>();

function tryLand(t: Ticket, opts: { force?: boolean } = {}): boolean {
  const kept = landsSoFar.get(t.id);
  landsSoFar.delete(t.id);
  const soFar = kept?.head === branchHead(t.id) ? kept : undefined;
  const force = opts.force || soFar?.force || false;
  // The merge-base the review passed against in this land, while the base
  // keeps moving under it. See "rebasing again" below.
  let reviewedOn = soFar?.reviewedOn ?? null;
  // Whether an agent has been at it since the base last moved: its resolution, or
  // a renumbering, and the one repair that gets.
  let resolved = soFar?.resolved ?? false;
  let repaired = soFar?.repaired ?? false;
  let races = soFar?.races ?? 0;
  /** No gate slot: `takeGateSlot` has said so. */
  const putOff = (): false => {
    const head = branchHead(t.id);
    if (head) {
      landsSoFar.set(t.id, {
        head,
        force,
        races,
        reviewedOn,
        resolved,
        repaired,
      });
    }
    return false;
  };
  for (; ; races += 1, resolved = false, repaired = false) {
    // The round has taken it for the first pass. Not for a retry that a person
    // asked for, nor after a base that moved.
    if (!takeGateSlot(t.id)) return putOff();
    // A loop, because a resolution is made against the base as it was when the
    // resolver started, and a land elsewhere can move it meanwhile. After a
    // resolution the rebase is asked again: one `is-ancestor` call when nothing
    // moved, a clean rebase over the new commits most other times, and a second
    // resolver pass when those conflict too. Then it parks — each pass is up to
    // twenty minutes a stop, and a base that outruns the resolver twice will a
    // third time.
    const baseBefore = baseBeforeLands(t.id);
    // Not `baseBefore`: a session that rebased the slice has moved that one.
    const installedOn = recordedBase(t.id) ?? sitsOn(t.id);
    rmSync(gateReportPath(t.id), { force: true });
    for (let passes = 0; ; passes += 1) {
      const rebase = rebaseOntoBase(t);
      if (rebase.ok) break;
      // Under --auto there is nobody at the prompt to press [a], so the decision
      // is made here instead of being offered. The argument: --auto already lets
      // an unwatched agent write code that reaches the base branch gated only by
      // the gates and the spec review, and a resolution passes through the SAME
      // gates and the same review of the rebased diff. It is strictly less
      // exposure than the slice it is fixing. --no-auto-resolve opts out, and an
      // interactive run is asked rather than told. --auto-resolve asks for the
      // same without --auto, where `-y` or a missing TTY parks before any offer.
      const decide = resolveUnasked;
      if (decide && passes >= RESOLVE_PASSES) {
        return park(
          t,
          "rebase",
          `${baseBranch} moved twice while the agent was resolving, and the newest commits conflict too`,
        );
      }
      if (!decide || !resolveConflict(t, rebase.conflicted)) {
        return park(
          t,
          "rebase",
          decide
            ? "the rebase failed and the agent could not resolve it"
            : "the rebase onto the base branch failed",
          // No second [a] after an attempt that already failed: one attempt per
          // branch head, which is the rule `Parked` already encodes for reviews.
          decide ? undefined : rebase.conflicted,
        );
      }
      resolved = true;
      repaired = false;
    }
    // Here, before anything that can end this land: see `LAND_BASE_RECORD`.
    if (resolved) dropLandBase(t.id);
    else recordLandBase(t.id, baseBefore);
    // Before anything commits all that is in the tree, as the renumbering and
    // the refresh do: a file someone wrote after the slice was marked done
    // landed on the base inside "chore: refresh after the rebase". After the
    // rebase, because a resolution can take long enough to write one.
    if (worktreeDirty(t.id)) return park(t, "gates", DIRTY_WORKTREE);
    // After the rebase, so the tree is the one about to land, with whatever
    // took this slice's number meanwhile. `[f]` lands past it, for the reader
    // who knows the two names are meant to share it.
    const clashes = force ? [] : numberClashesIn(t.id);
    if (clashes.length) {
      if (!resolveUnasked || !renumber(t, clashes)) {
        return park(t, "rebase", clashReason(clashes));
      }
      resolved = true;
      repaired = false;
      dropLandBase(t.id);
    }
    // The agent had none, and what follows uses the machine: the install, then
    // the gates.
    if (!takeGateSlot(t.id)) {
      // A worktree from before there was a record. Once it is rebased, nothing
      // else says what it was installed against.
      if (installedOn && !recordedBase(t.id)) recordBase(t.id, installedOn);
      return putOff();
    }
    // Before the install step, which would fail over the same lockfile and park the
    // slice with less to go on.
    const lockfile = lockfileRed(t.id, worktreeChanges(t.id));
    if (lockfile) {
      if (lockfileToSession(t, resolved ? null : baseBefore)) return false;
      return park(t, "gates", lockfile);
    }
    // Without a base to compare with there is nothing to say what is stale,
    // and the land does not run every step on a guess.
    const caughtUp = installedOn ? catchUp(t.id, installedOn, "land") : null;
    if (caughtUp && "failed" in caughtUp) {
      takeOutLeftovers(t.id);
      return park(t, "gates", caughtUp.failed);
    }
    // A branch the base already contains did not fail a gate: it landed
    // already, or the base was moved past it by hand. Parked as a land, with
    // the question, where it used to read "the gates are red" — which on
    // consumer-b sent people to the gates for a slice whose commits were on
    // the base all along. A dirty worktree is still the gates' refusal: the
    // uncommitted work is what there is to look at.
    let changed = worktreeChanges(t.id);
    if (changed.length === 0 && !worktreeDirty(t.id)) {
      return park(
        t,
        "land",
        `${branchFor(
          t.id,
        )} adds nothing to ${baseBranch} — every commit on it is already there. Did it land already, or was ${baseBranch} moved past it by hand? If its work is on ${baseBranch}, ./scripts/slice-land.sh ${
          t.id
        } from the main checkout closes the ticket and removes the worktree`,
      );
    }
    while (!gatesPass(t.id, changed)) {
      if (gatesPutOff.has(t.id)) return putOff();
      // CI that never started judged nothing: there is no failure for a
      // resolver to repair, and the slice is not the cause.
      const unjudged = gatesUnavailable.get(t.id);
      if (unjudged) return park(t, "ci", unjudged);
      // A clean rebase the gates refuse goes back to a session once, under
      // --auto. A resolution goes back to its resolver once, with what they
      // said. Anything else parks as it always did.
      if (!resolved) {
        const red = redAfterRebase(t, baseBefore, changed);
        if (red.sentBack) return false;
        return park(t, "gates", red.reason);
      }
      if (repaired) {
        saveGateReport(t, null);
        return park(t, "gates", "the gates are red after the repair too");
      }
      if (!repairResolution(t, gateFailures.get(t.id) ?? "(no output)")) {
        saveGateReport(t, null);
        return park(t, "gates", "the gates are red");
      }
      repaired = true;
      if (!takeGateSlot(t.id)) return putOff();
      changed = worktreeChanges(t.id);
    }
    // The review that follows takes minutes, and next to nothing of this machine.
    giveGateSlot();
    // After the gates, not before: no point paying for a review of something
    // that doesn't compile, and the reviewer should see the rebased diff that
    // is actually about to land.
    //
    // Once per call, unless what it judged changed. After a race the slice's
    // diff is the same byte for byte when the new base commits touched none of
    // its files, and the review is ten minutes; the gates still run, because
    // what changed around the slice can break it without touching it. A
    // resolution is new code, and is always reviewed.
    const onBase = mergeBase(t.id);
    const reviewed = !force && reviewEnabled;
    if (
      reviewed &&
      reviewedOn &&
      onBase &&
      !resolved &&
      baseTouched(t.id, reviewedOn, onBase).length === 0
    ) {
      console.log(
        `  review skipped — the new commits on ${baseBranch} touch none of ${ref(
          t.id,
        )}'s files`,
      );
    } else if (!force) {
      const refused = reviewSlice(t);
      if (refused) return park(t, "review", refused);
    }
    reviewedOn = onBase;
    // The gates and the review take their time, and a person may have started a
    // session in it since. The land would remove the worktree under its agent.
    const since = liveSession(t.id);
    if (since !== null) {
      console.log(
        `  ${ref(
          t.id,
        )} not landed — a session was started in it meanwhile (pid ${since}). It lands when that one is done.`,
      );
      return false;
    }
    console.log(`  landing ${ref(t.id)} …`);
    // Read the file set BEFORE landing, because afterwards there is nothing to
    // read it from: `slice-land.sh` deletes the branch, and even before that the
    // fast-forward makes `base...branch` empty by definition. Taken here rather
    // than at the top of the function so it is the REBASED diff — what actually
    // reaches the base branch — and so a slice that never got past the gates
    // contributes nothing.
    const landing = changedFiles(t.id);
    const landingAdded = addedFiles(t.id);
    // The slice is rebased, so this is where its commits start.
    const landedFrom = baseHead();
    // Before the land too: what it is read from goes with the worktree.
    const used = effortLine(t.id, "landed");
    // `--end-session` in every mode: ending its agent after the removal is
    // what lets the tab close. slice-land.sh ends only a session that DECLARED
    // done, and without --auto that declaration is the person running
    // slice-done.sh — the report has been read by then, and the agent keeps
    // its own history. A hand land (no flag) still ends nothing.
    const { ok, status } = run(
      ["./scripts/slice-land.sh", t.id, "--end-session"],
      {
        inherit: true,
        allowFail: true,
      },
    );
    // Rebasing again: another land moved the base while this one was gated
    // and reviewed, or while slice-land.sh waited for the land lock. Parked,
    // it waited for the base to move AGAIN, which on consumer-a was hours
    // after the one move that mattered. The land lock is not stretched over
    // the gates and the review to prevent it: every other dispatcher's land
    // would wait behind a ten-minute review.
    if (status === LAND_DIVERGED && races < LAND_RACES) {
      const now = baseHead();
      console.log(
        `  ${ref(t.id)}: ${baseBranch} moved while it was being gated${
          reviewed ? " and reviewed" : ""
        }${now ? ` (now ${now.slice(0, 7)})` : ""} — rebasing again`,
      );
      continue;
    }
    if (status === LAND_DIVERGED) {
      return park(
        t,
        "land",
        `${baseBranch} moved under it ${
          races + 1
        } times between its rebase and its land`,
      );
    }
    // Exit 3 is not a refusal: the slice is pushed and closed, and only the
    // check after it failed. It is recorded as landed below, like any other.
    if (!ok && status !== LAND_AFTER_FAILED) {
      return park(
        t,
        "land",
        "slice-land.sh refused — a hold, a hook, or a push that failed; its output above says which",
      );
    }
    if (status === LAND_AFTER_FAILED) afterLandFailed(t.id);
    recordEffort(used);
    landedFiles.set(t.id, landing);
    landedAdded.set(t.id, landingAdded);
    closePending.set(t.id, { said: false });
    const landedAt = baseHead();
    if (landedAt) landedHeads.set(t.id, landedAt);
    if (landedFrom && landedAt) {
      landedRanges.set(t.id, { from: landedFrom, to: landedAt });
    }
    // Every slice that has a branch right now was open when this landed, and
    // stays so however often it is rebased or retried afterwards.
    for (const o of tickets) {
      if (!o.open || o.id === t.id || !branchHead(o.id)) continue;
      const under = landedWhileOpen.get(o.id);
      if (under) under.push(t.id);
      else landedWhileOpen.set(o.id, [t.id]);
    }
    noteLanded(t, landing);
    // Under --no-ci: the CI gates this slice would have run, and the CI
    // after the land, which this run does not read either.
    const notRun = [
      ...(skippedForNoCi.get(t.id) ?? []),
      ...(noCi && config.afterLandCi
        ? [`CI after the land: ${config.afterLandCi.workflows.join(", ")}`]
        : []),
    ];
    if (notRun.length) {
      noteWithoutCi(t.id, landedAt, notRun.join("; "), "--no-ci");
    }
    watchCiAfter(t.id, landedAt);
    const flaky = flakyGates.get(t.id);
    if (flaky) landedOnRetry.set(t.id, flaky);
    parked.delete(t.id);
    retriesSpent.delete(t.id);
    t.open = false;
    return true;
  }
}

/**
 * Done and waiting for a land: the round's landing filter and the round
 * line's "to land" count, in one place so the two cannot drift.
 *
 * The parked test is the caller's. The landing filter passes `isParked`,
 * which consumes a retry that is due; the round line only counts, and passes
 * a plain lookup.
 *
 * Not with a live session, done marker or not: slice-done.sh deletes `.slice-live`,
 * so with both there the marker is from before that session. A person starts one in
 * a slice whose land parked, and its first commit is the moved branch that ends the
 * park. That is asked first, so the retry waits for the session too.
 */
function awaitingLand(
  t: Ticket,
  isParkedNow: (id: TicketId) => boolean,
): boolean {
  return (
    t.open &&
    hasWorktree(t.id) &&
    // Before the parked test, which would consume a retry that is due: a base
    // that moved during someone's rebase is exactly when a land destroys
    // it. The retry waits for the rebase to end instead, and for a hold to
    // be released.
    !handsOff(t.id) &&
    // Pushed already: the land is finished from its record, not repeated.
    !hasLandRecord(t.id) &&
    !hasSession(t.id) &&
    // Parked slices are skipped until what they failed on changes. Without
    // this the same failing land is re-attempted every round for the life
    // of the run.
    !isParkedNow(t.id) &&
    (isReadyToLand(t.id) || (autoLand && autoFinished(t.id)))
  );
}

/** Who this run last said it waits for, so it is said once per holder. */
let reservationSaid = "";

/**
 * May this slice go from rebase to land now, or is another run on that road?
 *
 * Two runs on one repo land one at a time anyway. What they did not share was
 * the road there: on consumer-b three dispatchers lost races for an hour, because
 * each land threw away another run's rebase, gates and review, and #146 went round
 * three times and still parked. The README used to say the wait would be worse.
 * It is not, because the work it avoids is what takes the time.
 *
 * Never blocks: a run that finds it held skips landing this round and does the
 * rest of the round, starting sessions and all. A holder that is gone is taken
 * over. It is an optimisation and not a safety lock, so `LAND_RACES` stays for a
 * merge by hand, and nothing is worse off without it than it was.
 */
function reserveLand(t: Ticket): boolean {
  const dir = nextLandDir(repoRoot);
  const a = tryTake(dir, {
    pid: process.pid,
    started: processStart(process.pid) ?? "",
    label: ref(t.id),
    since: new Date().toISOString(),
  });
  if (a.taken) {
    reservationSaid = "";
    if (a.tookOver) {
      console.log(
        `  took over the land reservation from ${a.tookOver.label} (pid ${a.tookOver.pid}) — that process is no longer running`,
      );
    }
    return true;
  }
  const holder = a.holder
    ? `${a.holder.label}'s land (another run, pid ${a.holder.pid})`
    : "another run's land";
  if (holder !== reservationSaid) {
    reservationSaid = holder;
    console.log(
      `  ${ref(
        t.id,
      )} waits for ${holder}: landing first would throw away its rebase, gates and review. Trying again next round.`,
    );
  }
  return false;
}

function releaseLand(): void {
  release(nextLandDir(repoRoot), process.pid);
}

/** The gate slot this run has, by its directory, or null. */
let gateSlot: string | null = null;
/** The slice this run last said waits for one, so it is said once per wait. */
let gateSlotWait: TicketId | null = null;

/**
 * May this land run its gates now, or do as many lands as `landGatesAtOnce` allows
 * already run theirs on this machine? True when this run has a slot already.
 *
 * The reservation above keeps the lands of one repo apart. Runs in different repos
 * knew nothing of each other: on 2026-12-30 three of them ran a full suite each
 * at once, beside four sessions, and one that takes 4 minutes alone took 36. Two
 * at once are done sooner than one after the other. A third brings next to
 * nothing, and makes tests with a time limit fail.
 *
 * Never blocks, as the reservation does not: a land without a slot is put off to
 * the next round, and this one starts its sessions. Held from before the rebase
 * to the end of the gates that run here, those on the base alone included
 * (`gateOnBase`). Not while the resolver works, CI is waited for or the reviews run,
 * which use little of the machine.
 */
function takeGateSlot(id: TicketId): boolean {
  if (gateSlot) return true;
  const a = tryTakeGateSlot(
    {
      pid: process.pid,
      started: processStart(process.pid) ?? "",
      label: `${ref(id)} in ${repoName}`,
      since: new Date().toISOString(),
    },
    landGatesAtOnce || Number.POSITIVE_INFINITY,
  );
  if (a.taken) {
    gateSlot = a.dir;
    gateSlotWait = null;
    if (a.tookOver) {
      console.log(
        `  took over the gate slot of ${a.tookOver.label} (pid ${a.tookOver.pid}) — that process is no longer running`,
      );
    }
    return true;
  }
  if (gateSlotWait !== id) {
    gateSlotWait = id;
    const holders = a.holders.map((h) => `${h.label} (pid ${h.pid})`);
    console.log(
      `  ${ref(id)} waits for a gate slot: ${
        holders.length ? `the gates of ${holders.join(", ")}` : "other gates"
      } are running on this machine, and landGatesAtOnce is ${landGatesAtOnce}. Trying again next round.`,
    );
  }
  return false;
}

function giveGateSlot(): void {
  if (gateSlot) release(gateSlot, process.pid);
  gateSlot = null;
}
// A second stop signal exits in the middle of a round.
process.on("exit", giveGateSlot);

/**
 * Record the failure, ask what to do, and act on the answer.
 *
 * Split out of `tryLand` so that every failure path goes through the same
 * question. Before this, three of the four returned false with a different
 * message and identical behaviour — retry next round, indefinitely.
 */
function park(
  t: Ticket,
  kind: ParkKind,
  reason: string,
  conflicted?: string[],
): boolean {
  giveGateSlot();
  // Read before the question, which can take any amount of time to answer.
  const spent = retriesSpent.get(t.id) ?? 0;
  const record: Parked = {
    reason,
    kind,
    head: branchHead(t.id) ?? "",
    base: mergeBase(t.id) ?? "",
    // Only a review park can be un-parked by the ticket, so only it pays the
    // tracker call.
    body: kind === "review" ? bodyHash(t.id) ?? undefined : undefined,
    autoRetries: spent,
  };
  // A person may be gone for hours, and other runs should not wait on that. A
  // retry they ask for goes on unreserved, with today's risk of a lost race.
  if (!assumeYes && process.stdin.isTTY) releaseLand();
  switch (askAboutBlocked(t, reason, waysOut(t.id, kind, spent), conflicted)) {
    case "resolve":
      // A successful resolution leaves the branch rebased, so the tryLand it
      // re-enters finds the base branch already an ancestor and goes straight
      // to the gates. A failed one falls through to the same question without
      // the [a] — the resolver has had its attempt at this branch head.
      if (resolveConflict(t, conflicted ?? [])) return tryLand(t);
      return park(t, "rebase", "the agent could not resolve the conflict");
    case "retry":
      return tryLand(t);
    case "force":
      console.log(
        `  landing ${ref(t.id)} without the review, at your request …`,
      );
      return tryLand(t, { force: true });
    case "quit":
      stopRequested = true;
      break;
  }
  // The count moves onto the record here, and only here: an answer that
  // tries again goes back through `tryLand`, whose next park reads it.
  retriesSpent.delete(t.id);
  parked.set(t.id, record);
  recordEffort(effortLine(t.id, "parked"));
  return false;
}

// ─── overlap ──────────────────────────────────────────────────────────────

/**
 * Changed files per slice, cached against the branch head they were read at.
 *
 * The poll loop asks every round, and a whole-branch `git diff` is not free at
 * four slices a round for an hour. A slice's answer can only change when its
 * branch moves, and `branchHead` is one `rev-parse` — so the diff fires on a
 * commit and never on a heartbeat.
 */
const changedCache = new Map<TicketId, { head: string; files: string[] }>();

/**
 * What this slice has changed relative to where it forked.
 *
 * Three dots, not two: `A...B` diffs from the MERGE BASE, so a base branch
 * that has moved on — and every land moves it — does not read as this slice
 * having reverted whatever somebody else landed.
 *
 * It also means a landed slice reports nothing here, which is why `tryLand`
 * snapshots the answer into `landedFiles` on its way past. This used to be
 * described as landed work dropping out of the report for free; it is the
 * opposite, and see slice-overlap.ts for the wave that demonstrated it.
 *
 * Empty for a branch that does not exist yet, or a diff that fails. No commits
 * is not an error here; it is a slice that has not written anything down yet.
 */
function changedFiles(id: TicketId): string[] {
  const head = branchHead(id);
  if (!head) return [];
  const hit = changedCache.get(id);
  if (hit?.head === head) return hit.files;
  const { ok, out } = run(
    ["git", "diff", "--name-only", `${baseBranch}...${branchFor(id)}`],
    { allowFail: true },
  );
  const files = ok
    ? out
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  changedCache.set(id, { head, files });
  return files;
}

const addedCache = new Map<TicketId, { head: string; files: string[] }>();

/**
 * The files this slice ADDED, as `changedFiles` reads its changes: the
 * numbered-file warning compares these. `--no-renames`, so a renamed file
 * counts as added under its new name.
 */
function addedFiles(id: TicketId): string[] {
  const head = branchHead(id);
  if (!head) return [];
  const hit = addedCache.get(id);
  if (hit?.head === head) return hit.files;
  const { ok, out } = run(
    [
      "git",
      "diff",
      "--no-renames",
      "--diff-filter=A",
      "--name-only",
      `${baseBranch}...${branchFor(id)}`,
    ],
    { allowFail: true },
  );
  const files = ok
    ? out
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
  addedCache.set(id, { head, files });
  return files;
}

/** What each landed slice added, for the numbered-file warning; see `landedFiles`. */
const landedAdded = new Map<TicketId, string[]>();

/**
 * What each landed slice put on the base branch, kept for the rest of the run.
 *
 * A land is the thing that MOVES the base branch, which is what forces every
 * still-open slice to rebase over the landed files — so this is the moment the
 * overlap matters most, and the moment `changedFiles` can no longer see it.
 * Written by `tryLand`; never cleared, because the base branch does not
 * un-move.
 */
const landedFiles = new Map<TicketId, string[]>();

/**
 * The base branch's head right after each slice landed. An open slice whose
 * branch contains that commit was cut, or rebased, on top of the landed work
 * and has nothing left to rebase over: see `containsLanded`.
 */
const landedHeads = new Map<TicketId, string>();

/** The base branch before and after each land: that slice's commits. */
const landedRanges = new Map<TicketId, { from: string; to: string }>();

/**
 * Where `slice-land.sh` keeps the record of a land that pushed and has not
 * finished — see "A land that already pushed" there. A ticket with one is
 * neither started nor landed: what is left of it is the record's to finish.
 */
let commonDirPath: string | undefined;
const commonDir = () => {
  commonDirPath ??= run([
    "git",
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]).out;
  return commonDirPath;
};
const landRecord = (id: TicketId) =>
  join(commonDir(), `azelf-landed-${id}.txt`);
const hasLandRecord = (id: TicketId) => existsSync(landRecord(id));

/**
 * Once its ticket is closed, a record with no worktree and no branch behind it
 * has nothing left to finish. Deleted then, so the next run does not name it
 * as an interrupted land.
 */
function dropFinishedRecord(id: TicketId): void {
  if (!hasWorktree(id) && !branchHead(id)) {
    rmSync(landRecord(id), { force: true });
  }
}

/**
 * One dispatcher per ticket. On consumer-a a second run started on the same
 * five tickets fifteen seconds after the first, without a word: it read the
 * first one's conflict resolver at work as someone's hand rebase, and opened
 * a session of its own beside it. So a run takes `azelf-run-<ticket>.lock`
 * for every ticket in its plan before `proceed?`, and refuses to start over
 * any ticket a running process holds — rather than dropping those tickets
 * quietly, which would change the plan the person just approved. The lock is
 * slice-lock.ts's, so a holder that is no longer running is taken over, as
 * the land and gate locks are. `--gates` and `--retry` take none: they start
 * no session and land nothing.
 */
const runLock = (id: TicketId) => join(commonDir(), `azelf-run-${id}.lock`);

/** The running dispatcher that holds `id`, if there is one. */
function liveClaim(id: TicketId): Owner | null {
  const o = readOwner(runLock(id));
  return o && o.pid !== process.pid && isRunning(o) ? o : null;
}

/** Each holder once, with the tickets it holds, in the order first met. */
function byHolder(
  held: { id: TicketId; holder: Owner | null }[],
): { holder: Owner | null; ids: TicketId[] }[] {
  const groups: { holder: Owner | null; ids: TicketId[] }[] = [];
  for (const { id, holder } of held) {
    const g = groups.find(
      (o) => o.holder?.pid === holder?.pid && o.holder?.since === holder?.since,
    );
    if (g) g.ids.push(id);
    else groups.push({ holder, ids: [id] });
  }
  return groups;
}

/** `pid 45696, since 14:55` */
const pidSince = (o: Owner): string => {
  const since = new Date(o.since);
  const at = Number.isNaN(since.getTime())
    ? ""
    : `, since ${since.toLocaleTimeString("en-GB", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      })}`;
  return `pid ${o.pid}${at}`;
};

const heldLine = (holder: Owner | null, ids: TicketId[]): string => {
  const list = ids.map(ref).join(", ");
  const verb = ids.length === 1 ? "is" : "are";
  if (!holder) return `${list} ${verb} already being dispatched by another run`;
  return `${list} ${verb} already being dispatched by another run (${pidSince(
    holder,
  )}): ${holder.label}`;
};

/** `azelf run --auto 40 41 (pid 45696, since 14:55), with #40 #41` */
const describeRun = (r: Run): string =>
  `${r.owner.label} (${pidSince(r.owner)}), with ${r.ids.map(ref).join(" ")}`;

/**
 * The run a command to a running dispatcher means: the one that has every ticket
 * of `ids`, or without ids the only one there is. When that does not name one,
 * it lists the runs, each with the command that does, and exits 1. `command`
 * writes it for a run, or answers null when there is none.
 */
function runMeant(ids: TicketId[], command: (r: Run) => string | null): Run {
  const runs = liveRuns(commonDir());
  const has = (r: Run) => ids.some((id) => r.ids.includes(id));
  const nobodys = ids.filter((id) => !runs.some((r) => r.ids.includes(id)));
  const meant = ids.length === 0 ? runs : runs.filter(has);
  if (meant.length === 1 && nobodys.length === 0) return meant[0] as Run;
  if (runs.length === 0) {
    console.error("  ✗ no azelf run is going in this repo");
    process.exit(1);
  }
  console.error(
    nobodys.length > 0
      ? `  ✗ no run that is going has ${nobodys.map(ref).join(" or ")}. ${
          runs.length === 1 ? "There is this one" : "There are these"
        }:`
      : ids.length === 0
        ? `  ✗ ${runs.length} runs are going in this repo — name a ticket of the one you mean:`
        : `  ✗ ${ids.map(ref).join(", ")} are in ${
            meant.length
          } different runs — name the tickets of one at a time:`,
  );
  for (const r of nobodys.length > 0 ? runs : meant) {
    const its = command(r);
    console.error(
      its === null
        ? `\n    ${describeRun(r)}`
        : `\n    ${launcherCommand()} ${its}\n      ${describeRun(r)}`,
    );
  }
  process.exit(1);
}

/** Exits 1 over a run whose azelf does not read this request: see slice-steer.ts. */
function refuseUnread(r: Run, request: string): void {
  if (r.owner.reads?.includes(request)) return;
  console.error(
    `  ✗ the running dispatcher (${pidSince(
      r.owner,
    )}) was started with an azelf that does not know \`${request}\`, and would never read it. Stop it (${launcherCommand()} stop ${
      r.ids[0]
    }) and start it again: its sessions keep running, and the new run takes them over.`,
  );
  process.exit(1);
}

/** `--plan`: who holds what, said and nothing taken. */
function noteClaims(plan: Ticket[]): void {
  const held = plan.flatMap((t) => {
    const holder = liveClaim(t.id);
    return holder ? [{ id: t.id, holder }] : [];
  });
  if (held.length === 0) return;
  console.log("");
  for (const g of byHolder(held)) {
    console.log(`  ⚠ ${heldLine(g.holder, g.ids)}`);
  }
  console.log("    A dispatch of this plan stops there until that run ends.");
}

const claimed: TicketId[] = [];
/** The claims first: without them no command finds this run and asks again. */
function releaseClaims(): void {
  for (const id of claimed.splice(0)) release(runLock(id), process.pid);
  dropRequests(commonDir(), process.pid);
}

/**
 * Takes every ticket of the plan, or none and exits 1. Released when this
 * process exits, a stop by signal included: the first signal leaves through
 * the normal ending and the second through `process.exit`, and both run the
 * `exit` handler (see `stoppedBy`). Only SIGKILL leaves them to the next
 * run's takeover.
 */
let owner: Owner | undefined;
/** This run, as its claims name it: one owner for the plan and every join. */
function claimOwner(): Owner {
  owner ??= {
    pid: process.pid,
    started: processStart(process.pid) ?? "",
    label: ["azelf run", ...argv].join(" "),
    since: new Date().toISOString(),
    reads: READS,
  };
  return owner;
}

function claimTickets(plan: Ticket[]): void {
  // Before the first claim, which is what lets a command find this run.
  sweepRequests(commonDir());
  process.on("exit", releaseClaims);
  const me = claimOwner();
  const held: { id: TicketId; holder: Owner | null }[] = [];
  const tookOver: { id: TicketId; holder: Owner | null }[] = [];
  for (const t of plan) {
    const a = tryTake(runLock(t.id), me);
    if (!a.taken) held.push({ id: t.id, holder: a.holder });
    else {
      claimed.push(t.id);
      if (a.tookOver !== undefined) {
        tookOver.push({ id: t.id, holder: a.tookOver });
      }
    }
  }
  if (held.length > 0) {
    releaseClaims();
    console.error("");
    for (const g of byHolder(held)) {
      console.error(`✗ ${heldLine(g.holder, g.ids)}`);
    }
    const rest = plan
      .map((t) => t.id)
      .filter((id) => !held.some((h) => h.id === id));
    console.error(
      `  Two dispatchers on one ticket race each other's rebases, sessions and lands. ${
        rest.length
          ? "Stop that one first, or run the rest on their own:"
          : "Stop that one first."
      }`,
    );
    if (rest.length) console.error(`\n    ${runCommand(rest)}`);
    process.exit(1);
  }
  for (const { holder, ids } of byHolder(tookOver)) {
    const list = ids.map(ref).join(", ");
    console.log(
      holder
        ? `  took over ${list} from a dispatcher that is no longer running (pid ${holder.pid})`
        : `  took over ${list}, whose claim named no dispatcher`,
    );
  }
}

/**
 * Landed tickets the tracker has not yet been read as closed, and whether a
 * retry of the close has failed and said so. Kept from the land on.
 */
const closePending = new Map<TicketId, { said: boolean }>();

/**
 * The close after a land is `slice-land.sh`'s, and a failed one is only a
 * warning there: the code is pushed. On the same flaky network that ends a
 * read, it leaves a ticket open whose dependents' preps refuse while it is.
 * So once a round each landed ticket not yet seen closed is read, and if it
 * is still open the dispatcher closes it itself, with the comment the land
 * saved (see slice-land.sh) and a line saying whose close this is. A failed
 * read or close is tried again next round; seen closed, it is not read again.
 */
function retryCloses(): void {
  for (const [id, state] of closePending) {
    let open: boolean;
    try {
      open = tracker.get(id).state === "open";
    } catch {
      continue;
    }
    if (!open) {
      closePending.delete(id);
      dropFinishedRecord(id);
      continue;
    }
    const saved = join(
      run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"])
        .out,
      `azelf-close-${id}.txt`,
    );
    const head = landedHeads.get(id)?.slice(0, 7);
    let landed = `Landed on ${baseBranch}${head ? ` as ${head}` : ""}.`;
    try {
      landed = readFileSync(saved, "utf8").trim();
    } catch {}
    try {
      tracker.close(
        id,
        `${landed}\n\nClosed by the dispatcher on a later round: the close right after the land failed.`,
      );
    } catch (e) {
      if (!state.said) {
        console.log(
          `\n[round ${round}] couldn't close ${ref(id)} on ${
            tracker.name
          } — it landed; trying again every round: ${errorLine(e)}`,
        );
        state.said = true;
      }
      continue;
    }
    // Cleaned up before the line, so what the line reports is already true.
    rmSync(saved, { force: true });
    closePending.delete(id);
    dropFinishedRecord(id);
    console.log(
      `\n[round ${round}] closed ${ref(
        id,
      )} — the close after its land had failed`,
    );
  }
}

/**
 * For each slice, the slices that landed while it had a branch, in order.
 * Recorded at the land and not derived from ancestry later, because a slice
 * parked on red gates has already been rebased onto the landed work by the
 * time its land is retried, and is no less a slice whose author did not see
 * it.
 */
const landedWhileOpen = new Map<TicketId, TicketId[]>();

/** `is-ancestor` answers, keyed on both commits: neither side un-happens. */
const containsCache = new Map<string, boolean>();

/**
 * Does this open slice's branch already contain what that slice landed?
 * False when either commit cannot be read, which keeps the warning.
 */
function containsLanded(landed: TicketId, open: TicketId): boolean {
  const at = landedHeads.get(landed);
  const head = branchHead(open);
  if (!at || !head) return false;
  const key = `${at} ${head}`;
  const hit = containsCache.get(key);
  if (hit !== undefined) return hit;
  const { ok } = run(["git", "merge-base", "--is-ancestor", at, head], {
    allowFail: true,
  });
  containsCache.set(key, ok);
  return ok;
}

/** Pairs of heads git has answered for this run, by their answer. */
const conflictCache = new Map<string, string[]>();

/** Set when this git has no `merge-tree --write-tree` (before 2.38); said once. */
let mergeTreeUnavailable = false;

/**
 * The files that conflict when `a` and `b` merge — asked of git, not inferred
 * from file names. `git merge-tree --write-tree` does the merge in memory and
 * names the conflicted paths without touching a worktree: exit 0 is clean, 1
 * is a conflict with the paths after the tree on the first line. Git also
 * exits 1 for a ref it cannot merge, so a conflict is only one that starts
 * with a tree. Anything else is git unable to say (such a ref; no merge base;
 * a git too old for the flag), and that is null, which is not "clean": the
 * pair is then reported by file name alone. `slice-done.sh` asks the same.
 *
 * WHY THE REPORT ASKS
 * -------------------
 * It used to say "a land rebases, so edits that CLASH are already caught —
 * these are the ones that apply cleanly and still disagree", from the file
 * names alone. On consumer-b two slices each raised one inventory total by one,
 * on the same line with the same comment: the report said they applied
 * cleanly, and the second to land was parked at its rebase an hour later.
 * One `git merge-tree` by hand had shown the conflict at once.
 *
 * Cached by the two heads: a pair is asked again only when one of them moves,
 * so this costs one git call per overlapping pair per commit, not per round.
 * Null is not kept: a ref that is missing now can be there next round.
 */
function conflictBetween(
  a: { ref: string; head: string },
  b: { ref: string; head: string },
): string[] | null {
  if (mergeTreeUnavailable) return null;
  const key = [a.head, b.head].sort().join(":");
  const hit = conflictCache.get(key);
  if (hit !== undefined) return hit;
  const r = run(
    [
      "git",
      // Without it a name like ü.txt comes back as "\303\274.txt".
      "-c",
      "core.quotePath=false",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      a.ref,
      b.ref,
    ],
    { allowFail: true },
  );
  const [first = "", ...rest] = r.out.split("\n").map((l) => l.trim());
  let files: string[];
  if (r.status === 0) {
    files = [];
  } else if (r.status === 1 && /^[0-9a-f]{40,64}$/.test(first)) {
    files = rest.filter(Boolean);
  } else if (/unknown option|usage: git merge-tree/i.test(r.out)) {
    mergeTreeUnavailable = true;
    console.log(
      `\n  note: this git cannot say which overlapping slices will conflict (${first}); git 2.38 or later can. The report below names shared files only.`,
    );
    return null;
  } else {
    return null;
  }
  conflictCache.set(key, files);
  return files;
}

/**
 * The files git says will conflict within one overlap group: every pair of
 * its members, one merge-tree each. A landed member is stood in for by the
 * base branch, which contains it — so the round after a land, the open half
 * of a pair is checked against what actually landed, with no second code
 * path. No files means every pair merges clean, unless `unsure`: git could
 * not say for at least one of them.
 */
function conflictsIn(
  o: Overlap,
  open: Set<TicketId>,
): { files: string[]; unsure: boolean } {
  const files = new Set<string>();
  let unsure = false;
  const side = (id: TicketId) => {
    if (open.has(id)) {
      const head = branchHead(id);
      return head ? { ref: branchFor(id), head } : null;
    }
    const head = baseHead();
    return head ? { ref: baseBranch, head } : null;
  };
  for (let i = 0; i < o.tickets.length; i++) {
    for (let j = i + 1; j < o.tickets.length; j++) {
      const a = o.tickets[i] as TicketId;
      const b = o.tickets[j] as TicketId;
      // Two landed members are history the base branch reconciled already.
      if (!open.has(a) && !open.has(b)) continue;
      const sa = side(a);
      const sb = side(b);
      const found = sa && sb ? conflictBetween(sa, sb) : null;
      if (!found) unsure = true;
      for (const f of found ?? []) files.add(f);
    }
  }
  return { files: [...files].sort(), unsure };
}

/** The last report printed, so an unchanged one is not printed again. */
let lastOverlaps = "";

/** Files listed per collision before the rest are counted instead. */
const OVERLAP_FILES_SHOWN = 4;

/** Paths the report leaves out, from slice.config.ts. Matches nothing by default. */
const overlapIgnored = ignores(config.overlapIgnore ?? []);

/** Paths whose number is not a sequence, from slice.config.ts. */
const numberedIgnored = ignores(config.numberedIgnore ?? []);

/**
 * Say which open slices are editing the same files — once per change, not
 * once per round. A poll loop that reprints the same warning every 30s for an
 * hour has taught you to skip it by the third time.
 *
 * Two blocks. "Will conflict at the land" is what git says of a pair
 * (`conflictsIn`): the second to land meets a rebase conflict, so this is said
 * while both are open and someone can still decide which change stands.
 * "Editing the same files" is the rest — pairs that merge clean and may still
 * disagree, which no tool can see and a reader can.
 *
 * Printed BEFORE the land, so on the round where one of a colliding pair
 * lands, you read the collision and then read which half of it went to the
 * base branch, in that order.
 *
 * Warn-only, and deliberately: two slices touching one file is often correct
 * — a barrel file, a lockfile, the same test helper. The dispatcher cannot
 * tell which of those it is looking at, and a gate that guessed would block
 * the common case to catch the rare one. A conflict is a fact, and still only
 * said: the resolver or a park handles it at the land, as today.
 */
function reportOverlaps(all: Ticket[]): void {
  const changed = new Map<TicketId, string[]>();
  const open = new Set<TicketId>();
  for (const t of all) {
    if (t.open) {
      open.add(t.id);
      const files = changedFiles(t.id);
      if (files.length) changed.set(t.id, files);
      continue;
    }
    // Closed here means landed this run, and its files are still ahead of
    // every slice that was open then. `containsLanded` takes it back out for
    // a slice cut after the land. A ticket closed some other way never got a
    // snapshot.
    const landed = landedFiles.get(t.id);
    if (landed?.length) changed.set(t.id, landed);
  }

  reportNumberClashes(all, open);
  const overlaps = findOverlaps(changed, {
    open,
    ignore: overlapIgnored,
    absorbed: containsLanded,
  });
  // What git says of each group, asked once per pair of heads. Part of the
  // key: a pair that turns from clean to conflicting with one commit is a
  // change worth reprinting for.
  const verdicts = overlaps.map((o) => conflictsIn(o, open));
  const key = overlaps
    .map((o, i) => {
      const v = verdicts[i];
      return `${o.tickets.join(",")}:${o.files.join(",")}${
        v?.files.length ? `!${v.files.join(",")}` : ""
      }${v?.unsure ? "?" : ""}`;
    })
    .join("|");
  if (key === lastOverlaps) return;
  lastOverlaps = key;
  if (overlaps.length === 0) return;

  const anyLanded = overlaps.some((o) => o.tickets.some((id) => !open.has(id)));
  const idsOf = (o: Overlap) =>
    o.tickets.map((id) => (open.has(id) ? ref(id) : `${ref(id)}✓`)).join(" ");
  const line = (o: Overlap, files: string[]) => {
    const shown = files.slice(0, OVERLAP_FILES_SHOWN).join("  ");
    const rest = files.length - OVERLAP_FILES_SHOWN;
    const more = rest > 0 ? `  +${rest} more` : "";
    console.log(`     ${idsOf(o)}  ${shown}${more}`);
  };
  const clashing = overlaps.filter((_, i) => verdicts[i]?.files.length);
  const soft = overlaps.filter((_, i) => !verdicts[i]?.files.length);
  const unsure = soft.filter((o) => verdicts[overlaps.indexOf(o)]?.unsure);
  if (clashing.length) {
    console.log("\n  ⚠ slices will conflict at the land");
    for (const o of clashing) {
      line(o, verdicts[overlaps.indexOf(o)]?.files ?? []);
    }
    console.log(
      "     The second of each pair to land meets this at its rebase: the resolver,",
    );
    console.log(
      "     or a park. Settle it while both are open — say which change stands.",
    );
  }
  if (soft.length) {
    console.log("\n  ⚠ slices are editing the same files");
    for (const o of soft) line(o, o.files);
    if (unsure.length) {
      // A git too old to ask has been named once already.
      if (!mergeTreeUnavailable) {
        console.log(
          `     git could not say whether these conflict: ${unsure
            .map(idsOf)
            .join(", ")}`,
        );
      }
      console.log(
        "     A land rebases, so edits that CLASH are caught there. These may be",
      );
      console.log(
        "     the ones that apply cleanly and still disagree — worth a look while",
      );
      console.log("     both are open.");
    } else {
      console.log(
        "     These merge cleanly onto each other and may still disagree — worth a",
      );
      console.log("     look while both are open.");
    }
  }
  console.log("     Uncommitted work is not visible here.");
  if (anyLanded) {
    console.log(
      "     ✓ = already landed, so the open one has to rebase over it.",
    );
  }
}

/** The last numbered-file report printed; see `lastOverlaps`. */
let lastNumberClashes = "";

/**
 * Say which slices are adding files under the same number, once per change.
 * Paths that differ, so the report above is silent about them, and no rebase
 * stops on them either; the land renumbers the later one (`renumber`), or
 * parks it. Said here first, while the agents can still be told.
 */
function reportNumberClashes(all: Ticket[], open: Set<TicketId>): void {
  const added = new Map<TicketId, string[]>();
  for (const t of all) {
    const files = t.open ? addedFiles(t.id) : landedAdded.get(t.id);
    if (files?.length) added.set(t.id, files);
  }
  const clashes = findNumberClashes(added, { open, ignore: numberedIgnored });
  const key = clashes
    .map((o) => `${o.tickets.join(",")}:${o.files.join(",")}`)
    .join("|");
  if (key === lastNumberClashes) return;
  lastNumberClashes = key;
  if (clashes.length === 0) return;

  console.log("\n  ⚠ slices are adding files under the same number");
  for (const o of clashes) {
    const ids = o.tickets
      .map((id) => (open.has(id) ? ref(id) : `${ref(id)}✓`))
      .join(" ");
    console.log(`     ${ids}  ${o.files.join("  ")}`);
  }
  console.log(
    "     The names differ, so both rebase cleanly. The later land renumbers",
  );
  console.log(
    `     its file${
      resolveUnasked ? "" : " — or parks, without --auto-resolve"
    }. ✓ = already landed.`,
  );
}

// ─── main ─────────────────────────────────────────────────────────────────

// A ticket id is whatever the tracker says one is — `^[0-9]+$` on GitHub, so
// `--max 2` and `--interval 30` would read as tickets #2 and #30 if their
// values were not skipped here.
const explicit: TicketId[] = argv.filter(
  (a, i) => isTicketId(a) && !VALUE_FLAGS.has(argv[i - 1] ?? ""),
);
// `--parent <id>`: the run's set is the ready tickets under one parent, read
// again every round (joinChildren). With ids it would be two answers to one
// question, so it is refused rather than one of them quietly winning.
const parentId: TicketId | undefined = value("--parent");
if (parentId !== undefined) {
  if (!isTicketId(parentId)) {
    console.error(
      `--parent takes a ticket id${
        parentId.startsWith("-") ? "" : ` — "${parentId}" is not one`
      }`,
    );
    process.exit(64);
  }
  if (explicit.length) {
    console.error(
      "--parent and ticket ids are two answers to which tickets — pass one.",
    );
    process.exit(64);
  }
}
const planOnly = flag("--plan");
const once = flag("--once");
const assumeYes = flag("-y") || flag("--yes");
const autoLand = flag("--auto");
// The `[a]` option, and whether --auto takes it without asking. On by default
// wherever the agent has a resolver at all, because the failure it addresses —
// a rebase conflict between two slices of one wave — is the normal course of a
// wave finishing, and the four existing options do not resolve anything.
//
// The argument against, stated here rather than discovered later: a bad
// resolution is harder to spot in review than bad new code, because the diff
// reads as somebody else's work. If that proves true in practice the honest
// response is to make --auto offer rather than act — not to add a confidence
// heuristic on top of it.
const autoResolve = !flag("--no-auto-resolve");
if (flag("--auto-resolve") && !autoResolve) {
  console.error(
    "--auto-resolve and --no-auto-resolve contradict each other — pass one.",
  );
  process.exit(64);
}
// Whether a failed rebase goes to the agent without anyone being asked.
const resolveUnasked =
  Boolean(agent.resolve) && autoResolve && (autoLand || flag("--auto-resolve"));
const intervalMs = Number(value("--interval") ?? 30) * 1000;
// How long the round line stays quiet while nothing changes. A run that waits
// on one long slice otherwise prints the same line every 30 seconds for
// hours, and whoever reads the log later has to scroll past all of it. It
// still comes back this often, so a quiet run is not mistaken for a hung one.
// 0 prints it every round, as before; the tests use that as their clock.
const heartbeatMs = Number(process.env.SLICE_HEARTBEAT_SECONDS ?? 600) * 1000;

// `--retry <n>`: what `azelf retry` runs. It only writes the marker; the
// dispatcher that parked the slice consumes it next round (see `isParked`).
// Before any plan is loaded, because this answers without the tracker.
if (flag("--retry")) {
  const id = value("--retry") ?? "";
  if (!isTicketId(id)) {
    console.error("--retry needs one ticket id");
    process.exit(64);
  }
  const holder = liveClaim(id);
  // Without a worktree it can be parked over its prep, in a running dispatcher.
  if (!hasWorktree(id) && !holder) {
    console.error(
      `  ✗ ${ref(id)}: no worktree at ${worktreeFor(id)} — nothing to retry`,
    );
    process.exit(1);
  }
  writeFileSync(retryMarker(id), `${Date.now()}\n`);
  console.log(
    holder
      ? `  the running dispatcher (pid ${holder.pid}) retries ${ref(
          id,
        )} next round`
      : `  no running dispatcher has ${ref(
          id,
        )} — azelf run --auto ${id} starts one`,
  );
  process.exit(0);
}

// `--relaunch <n>`: what `azelf relaunch` runs. Before any plan is loaded, like
// --retry. `.slice-retry` un-parks it in a running dispatcher (`isParked`), and
// a run started after this removes that marker and finds `.slice-interrupted`.
if (flag("--relaunch")) {
  const id = value("--relaunch") ?? "";
  if (!isTicketId(id)) {
    console.error("--relaunch needs one ticket id");
    process.exit(64);
  }
  const refused = relaunchRefusal(id);
  if (refused) {
    console.error(`  ✗ ${ref(id)}: ${refused}`);
    process.exit(1);
  }
  const r = markForRelaunch(id);
  writeFileSync(join(worktreeFor(id), RETRY_MARKER), `${Date.now()}\n`);
  const said = r.gates ? "what the red gates said" : "the review's finding";
  console.log(
    `  ✓ ${ref(id)} goes back to a session${
      r.finding
        ? `, with ${said} in ${r.finding}`
        : r.source
          ? `, but without ${said}: git does not ignore ${LAST_BLOCK_DIR}/ in its worktree (run azelf init in the main checkout). It is in ${r.source}`
          : " — its last review gave no BLOCK to pass on"
    }.${r.effort}${endedSaid(r)}`,
  );
  const holder = liveClaim(id);
  console.log(
    holder
      ? `  the running dispatcher (pid ${holder.pid}) opens it next round`
      : `  no running dispatcher has ${ref(
          id,
        )} — azelf run --auto ${id} starts one`,
  );
  process.exit(0);
}

// `--hold <n>` and `--release <n>`: what `azelf hold` and `azelf release` run.
// A hold is git's worktree lock with azelf's reason on it (see slice-hold.ts):
// the dispatcher reads it every round, slice-land.sh and slice-session.sh
// refuse a held worktree, and git itself refuses to remove one. Before any
// plan is loaded, like --retry: neither needs the tracker.
if (flag("--hold") || flag("--release")) {
  const holding = flag("--hold");
  const id = value(holding ? "--hold" : "--release") ?? "";
  if (!isTicketId(id)) {
    console.error(`${holding ? "--hold" : "--release"} needs one ticket id`);
    process.exit(64);
  }
  const wt = worktreeFor(id);
  const held = holdOf(repoRoot, wt);
  const dispatcher = liveClaim(id);
  if (holding) {
    if (!hasWorktree(id)) {
      console.error(`  ✗ ${ref(id)}: no worktree at ${wt} — nothing to hold`);
      process.exit(1);
    }
    if (held) {
      console.error(
        `  ✗ ${ref(id)} is already ${describeHold(held)} — ${releaseCommand(
          id,
          wt,
          held,
        )} first`,
      );
      process.exit(1);
    }
    const by = value("--by") || process.env.USER || "someone";
    const why = value("--why") ?? "";
    const since = new Date().toISOString();
    const lock = run(
      ["git", "worktree", "lock", "--reason", holdReason(by, since, why), wt],
      { allowFail: true },
    );
    if (!lock.ok) {
      console.error(`  ✗ git worktree lock failed: ${lock.out}`);
      process.exit(1);
    }
    // Only where git ignores it, as `noteLanded`'s note: anywhere else it is
    // an untracked file, and a slice with one is not clean.
    if (
      run(["git", "check-ignore", "-q", HOLD_NOTE], {
        cwd: wt,
        allowFail: true,
      }).ok
    ) {
      writeFileSync(
        join(wt, HOLD_NOTE),
        `${describeHold({
          azelf: true,
          by,
          since,
          why,
          reason: "",
        })}\n\nThis worktree is in use by hand. The dispatcher does not land, relaunch or\nrebase it, slice-land.sh refuses it, and git worktree remove refuses it.\nDo not abort a rebase or reset anything in here. When the work is done:\n\n    azelf release ${id}\n`,
      );
    } else {
      console.log(
        `  (no ${HOLD_NOTE} note: git does not ignore it here yet — run \`azelf init\` once; the hold itself is in place)`,
      );
    }
    console.log(
      `  ✓ held ${ref(
        id,
      )} for ${by} — nothing lands, relaunches or removes it until azelf release ${id}`,
    );
    // Not when the session is the one holding it: that is slice-done.sh
    // --hand-over, and the session has just been told to end its turn.
    const session = by === SESSION_HOLDER ? null : liveSession(id);
    if (session !== null) {
      console.log(
        `  a session is running in it (pid ${session}): it carries on, and is neither landed nor relaunched while the hold stands`,
      );
    }
    if (dispatcher) {
      console.log(
        `  the running dispatcher (pid ${dispatcher.pid}) leaves it alone from its next round`,
      );
    }
    process.exit(0);
  }
  if (!held) {
    console.log(`  ${ref(id)} is not held — nothing to release`);
    process.exit(0);
  }
  if (!held.azelf) {
    console.error(
      `  ✗ ${ref(id)}'s worktree is ${describeHold(
        held,
      )}, not held by azelf hold — if whoever locked it is done: git worktree unlock ${wt}`,
    );
    process.exit(1);
  }
  const unlock = run(["git", "worktree", "unlock", wt], { allowFail: true });
  if (!unlock.ok) {
    console.error(`  ✗ git worktree unlock failed: ${unlock.out}`);
    process.exit(1);
  }
  rmSync(join(wt, HOLD_NOTE), { force: true });
  console.log(`  ✓ released ${ref(id)} — ${describeHold(held)}`);
  console.log(
    dispatcher
      ? `  the running dispatcher (pid ${dispatcher.pid}) takes it back next round`
      : `  no running dispatcher has ${ref(
          id,
        )} — azelf run --auto ${id} picks it up`,
  );
  process.exit(0);
}

/** What a command to a running dispatcher names: every argument that is no flag. */
const namedArgs = (): string[] =>
  argv.filter(
    (a, i) => !a.startsWith("-") && !VALUE_FLAGS.has(argv[i - 1] ?? ""),
  );

// `--drain [n] [--off]`: what `azelf drain` runs. It leaves the request for the
// running dispatcher, or takes it back (see slice-steer.ts and `noteDrain`).
// Before any plan is loaded, like --retry.
if (flag("--off") && !flag("--drain")) {
  console.error("--off goes with --drain: azelf drain [<ticket>] --off");
  process.exit(64);
}
if (flag("--drain")) {
  const off = flag("--off");
  const named = namedArgs();
  const id = named[0];
  if (named.length > 1 || (id !== undefined && !isTicketId(id))) {
    console.error(
      "--drain takes one ticket id or none: azelf drain [<ticket>] [--off]",
    );
    process.exit(64);
  }
  const command = (n?: TicketId) =>
    ["drain", ...(n === undefined ? [] : [n]), ...(off ? ["--off"] : [])].join(
      " ",
    );
  const meant = runMeant(named, (r) => command(r.ids[0]));
  refuseUnread(meant, "drain");
  const it = `the running dispatcher (${pidSince(meant.owner)})`;
  const already = drainAsked(commonDir(), meant.owner);
  if (off) {
    takeDrainBack(commonDir(), meant.owner.pid);
    console.log(
      already
        ? `  ✓ ${it} starts tickets again from its next round`
        : `  ${it} is not draining — nothing to take back`,
    );
    process.exit(0);
  }
  askToDrain(commonDir(), meant.owner);
  console.log(
    already
      ? `  ${it} is draining already`
      : `  ✓ ${it} starts nothing new from its next round. What has a worktree still lands, and then the run ends`,
  );
  console.log(`  azelf ${command(id)} --off takes it back until then`);
  process.exit(0);
}

// `--first <n…>`: what `azelf first` runs. It leaves the request for the running
// dispatcher, which moves the tickets and says it (`noteFirst`).
if (flag("--first")) {
  const ids = [...new Set(namedArgs())];
  if (ids.length === 0 || !ids.every(isTicketId)) {
    console.error("--first takes ticket ids: azelf first <ticket…>");
    process.exit(64);
  }
  const meant = runMeant(ids, (r) => {
    const its = ids.filter((id) => r.ids.includes(id));
    return its.length > 0 ? ["first", ...its].join(" ") : null;
  });
  refuseUnread(meant, "first");
  askFirst(commonDir(), meant.owner, ids);
  console.log(
    `  ✓ the running dispatcher (${pidSince(meant.owner)}) takes ${ids
      .map(ref)
      .join(
        ", ",
      )} first from now on. Its output says what moves, and why a ticket cannot start yet`,
  );
  process.exit(0);
}

// `--stop [n]`: what `azelf stop` runs. SIGINT to the dispatcher itself, whose
// pid its claims hold, and not to an `azelf run` around it. No request, so
// nothing is asked of the run's azelf: every one knows the signal, and what it
// does with it is `stoppedBy`'s. That includes a signal that comes during a
// land: it is seen when the round next waits, after the free slots are given
// out, so the round can still open a session. The command says so.
if (flag("--stop")) {
  const named = namedArgs();
  const id = named[0];
  if (named.length > 1 || (id !== undefined && !isTicketId(id))) {
    console.error("--stop takes one ticket id or none: azelf stop [<ticket>]");
    process.exit(64);
  }
  const meant = runMeant(named, (r) => `stop ${r.ids[0]}`);
  try {
    process.kill(meant.owner.pid, "SIGINT");
  } catch (e) {
    console.error(`  ✗ could not stop ${describeRun(meant)}: ${errorLine(e)}`);
    process.exit(1);
  }
  console.log(`  ✓ told this run to stop: ${describeRun(meant)}`);
  console.log(
    "  It finishes the round it is in first: a gate or a land in progress, and what it starts after that. Its own output then ends with the command that picks it up again",
  );
  console.log(
    "  Its sessions keep running, and nothing lands them until it is picked up",
  );
  process.exit(0);
}

/**
 * The ticket whose worktree the current directory is, read from its branch
 * through `branchPattern`. Exits 64 when the directory is on no slice branch —
 * the main checkout, a detached HEAD — because then nothing says which slice.
 */
/** Left in a slice's worktree by `--on-base`: the last run's base and result. */
const BASELINE = ".slice-baseline";

/** Output lines `.slice-baseline` keeps. */
const BASELINE_TAIL = 40;

/**
 * `--on-base`: run one command on the slice's base, without its changes, and
 * say how it went. consumer-b's rule wants a suite baseline as a pair, SHA and
 * result, on the base: a session built that checkout by hand in its
 * scratchpad, and two lands later the baseline matched a base nobody would
 * land on (Backend #240).
 *
 * The base is the merge base, the commit the branch sits on: "mine without my
 * changes". When the base branch has moved past it, the run says by how many
 * commits, since the land will compare against the newer one. The checkout is
 * installed like a prep, not linked to the slice's dependencies: the run is
 * the point, and the base's are the base's. It is its own directory, beside
 * the worktree, so it never meets a land's `-base-test`.
 *
 * A command, not the gates: on the base they read an empty diff, and pass for
 * nothing. The command's output streams as it runs, and its exit code is this
 * one's. `.slice-baseline` in the slice's worktree is overwritten each run, and
 * written only where git ignores it, as `.slice-landed.md` is.
 */
async function onBase(id: TicketId, cmd: string[]): Promise<number> {
  if (!hasWorktree(id)) {
    console.error(`  ✗ ${ref(id)}: no worktree at ${worktreeFor(id)}`);
    return 1;
  }
  const at = mergeBase(id);
  if (!at) {
    console.error(
      `  ✗ ${ref(id)}: ${branchFor(id)} and ${baseBranch} have no merge base`,
    );
    return 1;
  }
  const ahead = Number(
    run(["git", "rev-list", "--count", `${at}..${baseBranch}`], {
      allowFail: true,
    }).out.trim() || 0,
  );
  console.log(
    `  base ${at.slice(0, 12)}${
      ahead > 0
        ? ` (${baseBranch} is ${ahead} commit(s) ahead — rebase first for the land's baseline)`
        : ""
    }`,
  );

  const dir = `${worktreeFor(id)}-on-base`;
  // A stop removes the checkout too: passed on to the command, which ends,
  // and the `finally` below runs. Without a handler bun would die at once and
  // leave the checkout behind.
  let child: ReturnType<typeof spawn> | null = null;
  const pass = (sig: NodeJS.Signals) => () => {
    child?.kill(sig);
  };
  const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(
    (sig) => [sig, pass(sig)] as const,
  );
  for (const [sig, h] of handlers) process.on(sig, h);
  const started = Date.now();
  let tail: string[] = [];
  let code: number;
  try {
    const unmade = throwawayCheckout(dir, at, "install");
    if (unmade) {
      console.error(`  ✗ ${unmade}`);
      return 1;
    }
    console.log(`  running in ${dir}: ${cmd.join(" ")}`);
    let partial = "";
    const keep = (chunk: Buffer, to: NodeJS.WriteStream) => {
      to.write(chunk);
      const lines = (partial + chunk.toString("utf8")).split("\n");
      partial = lines.pop() ?? "";
      tail = [...tail, ...lines].slice(-BASELINE_TAIL);
    };
    code = await new Promise<number>((resolve) => {
      const c = spawn(cmd[0] as string, cmd.slice(1), {
        cwd: dir,
        stdio: ["inherit", "pipe", "pipe"],
      });
      child = c;
      c.stdout?.on("data", (b: Buffer) => keep(b, process.stdout));
      c.stderr?.on("data", (b: Buffer) => keep(b, process.stderr));
      c.on("error", (e) => {
        console.error(`  ✗ could not run ${cmd[0]}: ${e.message}`);
        resolve(127);
      });
      c.on("close", (status, signal) =>
        resolve(
          status ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1),
        ),
      );
    });
    if (partial) tail = [...tail, partial].slice(-BASELINE_TAIL);
  } finally {
    removeThrowaway(dir);
    for (const [sig, h] of handlers) process.off(sig, h);
  }

  const took = duration(Date.now() - started);
  console.log(
    `  ${code === 0 ? "✓" : "✗"} on the base (${at.slice(
      0,
      12,
    )}): exit ${code}, in ${took}`,
  );
  const wt = worktreeFor(id);
  const { ok: ignored } = run(["git", "check-ignore", "-q", BASELINE], {
    cwd: wt,
    allowFail: true,
  });
  if (!ignored) {
    console.log(
      `  ${BASELINE} not written: git does not ignore it in this worktree, and it would make the slice dirty. Run azelf init in the main checkout.`,
    );
    return code;
  }
  writeFileSync(
    join(wt, BASELINE),
    `base: ${at}
command: ${cmd.join(" ")}
exit: ${code}
at: ${new Date(started).toISOString()}
took: ${took}
${
  ahead > 0 ? `${baseBranch} was ${ahead} commit(s) ahead of this base\n` : ""
}last ${BASELINE_TAIL} lines of output:
${tail.join("\n") || "(no output)"}
`,
  );
  console.log(`  written to ${BASELINE}`);
  return code;
}

function sliceHere(mode = "--gates"): TicketId {
  const branch = run(["git", "branch", "--show-current"], {
    allowFail: true,
    cwd: process.cwd(),
  }).out.trim();
  const id = branch ? ticketFromBranch(branch) : null;
  if (id === null) {
    console.error(
      `${mode} needs a ticket id, or a slice worktree to run from — ${
        branch
          ? `\`${branch}\` is not a slice branch`
          : "this is a detached HEAD"
      } (branchPattern is ${config.branchPattern})`,
    );
    process.exit(64);
  }
  return id;
}

/**
 * `--refresh`: what the land does after its rebase, for a session after a rebase
 * of its own (see `catchUp`). Without it the session runs its gates against the
 * dependencies and generated files of the old base. It commits nothing.
 */
function refreshHere(id: TicketId): number {
  if (!hasWorktree(id)) {
    console.error(`  ✗ ${ref(id)}: no worktree at ${worktreeFor(id)}`);
    return 1;
  }
  const wt = worktreeFor(id);
  // The branch is still where it was before the rebase, and the tree is not.
  const busy = handWork(wt);
  if (busy) {
    console.error(
      `  ✗ ${ref(id)}: a ${busy} is in progress in ${wt} — finish it first`,
    );
    return 1;
  }
  const at = sitsOn(id);
  if (!at) {
    console.error(
      `  ✗ ${ref(id)}: ${branchFor(id)} and ${baseBranch} have no merge base`,
    );
    return 1;
  }
  const done = catchUp(id, recordedBase(id), "session");
  if ("failed" in done) {
    console.error(`  ✗ ${ref(id)}: ${done.failed}`);
    return 1;
  }
  const on = `${baseBranch} at ${at.slice(0, 12)}`;
  if (done.ran.length === 0) {
    console.log(`✓ ${ref(id)}: nothing to install or refresh — it is on ${on}`);
    return 0;
  }
  console.log(`✓ ${ref(id)} is up to date with ${on}: ${done.ran.join(", ")}`);
  const uncommitted = [
    ...pathsFrom(wt, ["diff", "--name-only", "HEAD"]),
    ...pathsFrom(wt, ["ls-files", "--others", "--exclude-standard"]),
  ];
  if (uncommitted.length) {
    console.log(`  not committed yet: ${uncommitted.join(", ")}`);
    console.log(
      "  commit what the steps changed before you run the gates: they need a clean tree",
    );
  }
  return 0;
}

/**
 * `--gates --at-commit`: what `session-commit.sh` runs after a commit in a
 * slice worktree whose config has an `atCommit` gate. Those gates only, on the
 * tree as it is, the session's changes in progress included (`dirtyOk`), and
 * every red one (`keepGoing`). A warning and nothing more: no gate lock, since a
 * commit does not wait behind a land; no `last-gate.log`, which belongs to the
 * gates the session runs to finish; and exit 0 whatever it found, so a commit's
 * exit stays the commit's. The land runs the same gates on a clean tree, and
 * that run is the verdict. Silent when green, and outside a slice branch.
 */
function atCommitGates(): never {
  const here = (cmd: string[]) =>
    run(cmd, { cwd: process.cwd(), allowFail: true }).out.trim();
  const branch = here(["git", "branch", "--show-current"]);
  const gates = config.gates.filter((g) => g.atCommit);
  if (!branch || ticketFromBranch(branch) === null || !gates.length) {
    process.exit(0);
  }
  const wt = here(["git", "rev-parse", "--show-toplevel"]);
  const changed = here(["git", "diff", "--name-only", `${baseBranch}...HEAD`])
    .split("\n")
    .filter(Boolean);
  if (!wt || !changed.length) process.exit(0);

  let result: ReturnType<typeof runGates>;
  try {
    result = runGates(gates, {
      worktree: wt,
      baselineDir: repoRoot,
      changedFiles: changed,
      exec: (cmd, cwd) => run(cmd, { cwd, allowFail: true }),
      keepGoing: true,
      dirtyOk: true,
    });
  } catch (e) {
    console.log(
      `⚠ the commit-time gates could not run: ${
        e instanceof Error ? e.message : String(e)
      } — the commit stands`,
    );
    process.exit(0);
  }
  if (result.ok) process.exit(0);

  const DETAIL_LINES = 10;
  for (const f of result.failures) {
    console.log(`⚠ ${f.why}`);
    const lines = f.detail ?? [];
    for (const l of lines.slice(0, DETAIL_LINES)) console.log(`      ${l}`);
    if (lines.length > DETAIL_LINES) {
      console.log(`      … ${lines.length - DETAIL_LINES} more`);
    }
  }
  const one = result.failures.length === 1;
  console.log(
    `  The commit stands. The land runs ${
      one ? "this gate" : "these gates"
    } too, and refuses the slice while ${
      one ? "it is" : "one is"
    } red: fix it now, or say so with ./scripts/slice-finished.sh --stuck.`,
  );
  process.exit(0);
}

if (flag("--at-commit")) {
  if (!flag("--gates") || explicit.length) {
    console.error(
      "--at-commit goes with --gates, and judges the slice whose worktree you are in: azelf run --gates --at-commit",
    );
    process.exit(64);
  }
  atCommitGates();
}

// `--gates [n…]`: the landing gates, and nothing else — no tracker, no
// rebase, no land. The worktree is judged exactly as it sits. This is how to
// check a slice by hand, and how the gate shapes were proven against real
// worktrees. A gate that judges the pushed commit (`ciRuns`) is skipped and
// said to run at the land.
//
// Without an id, the slice is the one the current directory is the worktree
// of: that is `azelf gates` from inside a session, whose branch names its
// ticket. `--no-lock` is what that verb passes: a session's own check does
// not wait behind a land's gate run (see gatesPass).
if (flag("--gates")) {
  const ids = explicit.length ? explicit : [sliceHere()];
  let allOk = true;
  for (const n of ids) {
    if (!hasWorktree(n)) {
      console.log(`  ✗ ${ref(n)}: no worktree at ${worktreeFor(n)}`);
      allOk = false;
      continue;
    }
    // As the land does, so that a session finds it before it says done. Not on a
    // dirty tree, which is refused below: the land judges what is committed.
    const changed = worktreeChanges(n);
    if (!worktreeDirty(n) && lockfileRed(n, changed)) {
      allOk = false;
      if (!flag("--keep-going")) continue;
    }
    if (
      gatesPass(n, changed, {
        byHand: true,
        lock: !flag("--no-lock"),
        keepGoing: flag("--keep-going"),
      })
    ) {
      console.log(`  ✓ ${ref(n)} passes every gate`);
    } else allOk = false;
  }
  process.exit(allOk ? 0 : 1);
}

// `--refresh [n]`: the install and `refresh` steps the land runs after its
// rebase, for a slice that was rebased by its session. No tracker, no gates.
if (flag("--refresh")) {
  if (explicit.length > 1) {
    console.error("usage: azelf refresh [<ticket>]");
    process.exit(64);
  }
  // Asked before the branch is: a rebase in progress has none checked out, and
  // "this is a detached HEAD" would not say what to do.
  const busy = explicit.length ? null : handWork(process.cwd());
  if (busy) {
    console.error(`  ✗ a ${busy} is in progress here — finish it first`);
    process.exit(1);
  }
  process.exit(refreshHere(explicit[0] ?? sliceHere("--refresh")));
}

// `--on-base [n] -- <cmd…>`: one command at the slice's merge base, in a
// throwaway checkout, its result in `.slice-baseline`. No tracker, no gates.
if (flag("--on-base")) {
  if (explicit.length > 1 || onBaseCommand.length === 0) {
    console.error(
      "usage: azelf on-base [<ticket>] -- <command…>   (the command runs at the slice's merge base)",
    );
    process.exit(64);
  }
  process.exit(
    await onBase(explicit[0] ?? sliceHere("--on-base"), onBaseCommand),
  );
}

console.log(`── reading the plan from ${tracker.name} ──────────────────────`);

/**
 * How a read of the plan outlives an outage. Mid-run a failed read is forgiven
 * (`noteUnreadable`); here it used to be a stack trace and an exit, on consumer-b
 * for an `i/o timeout` that had cleared a minute later.
 *
 * A retried call has already failed for half a minute by the time it throws. So
 * under -y, where nobody is there to run it again, the wait is the mid-run
 * ceiling and a read a minute, and a sleep starts it again, as it does there. A
 * person at the prompt gets the line at once. In both cases the exit is 75,
 * EX_TEMPFAIL as slice-land.sh uses it, and no stack: this is not a bug.
 * Everything else that throws is one, and keeps its stack.
 */
function loadPlan(
  ids: TicketId[],
  parent?: TicketId,
): ReturnType<typeof loadTickets> {
  // A quarter of the ceiling when that is shorter, so a test's two seconds work.
  const waitMs = Math.min(60_000, trackerOutageMs / 4);
  const since = Date.now();
  let told = false;
  for (;;) {
    try {
      return loadTickets(ids, parent);
    } catch (e) {
      if (!isTrackerUnavailable(e)) throw e;
      const said = (e as Error).message
        .split("\n")[0]
        ?.replace(/ failed:$/, "");
      const line = `tracker unreachable: ${said} (${errorLine(e)})`;
      const waited = awakeSince(since);
      if (!assumeYes || waited >= trackerOutageMs) {
        console.error(`\n  ✗ ${line}`);
        process.exit(75);
      }
      if (!told) {
        console.log(
          `  ${line} — trying again for up to ${duration(trackerOutageMs)}`,
        );
        told = true;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}
const { tickets, epics, namedEpics, unlabelled, missingEdges } = loadPlan(
  explicit,
  parentId,
);
// Before the empty check, not after: if every ready ticket turned out to be a
// heading over the others, "nothing to run" is true and useless. The reason has
// to come first or the run looks broken.
printEpics(epics);
if (tickets.length === 0 && parentId !== undefined) {
  console.log(
    `no ready tickets under ${ref(parentId)} — label one ${
      config.readyLabel
    }, or give it a ## Parent section naming ${ref(parentId)}`,
  );
  process.exit(0);
}
if (tickets.length === 0) {
  console.log(
    epics.length
      ? `\nevery ready ticket is an epic — label a child ${config.readyLabel}, or run one by id.`
      : `no open ${config.readyLabel} tickets — nothing to run.`,
  );
  process.exit(0);
}

// Acts on the discrepancies instead of reporting them, and then stops: the
// edges it writes are the input to the plan, so a tree printed after this
// would be the one computed before the change.
if (flag("--sync-edges")) {
  syncEdges(missingEdges, assumeYes);
  process.exit(0);
}

assignWaves(tickets);
// Before the tree is printed: it says in which order labelled tickets run.
askWhoWaits(tickets);
moveWaitedFor(tickets);
const width = printTree(tickets);
printWaitedFor(tickets, tickets);
const ignoreBodyBlockers = flag("--ignore-body-blockers");
printMissingEdges(missingEdges, tickets, ignoreBodyBlockers);
printNamed(namedEpics, unlabelled, tickets);
noteBaseAgainstOrigin(!planOnly);
// Not under --plan: a plan reads, and moving the checkout is not reading.
if (!planOnly) syncBaseWithOrigin({ fetch: false });
if (missingEdges.length > 0 && !ignoreBodyBlockers) {
  refuseOverBodyBlockers(!planOnly);
}
// A let: under --parent a child that joins can widen the tree (joinChildren).
let maxParallel = Number(value("--max") ?? width);

if (planOnly) {
  planStartCheck(tickets);
  noteClaims(tickets);
  process.exit(0);
}
claimTickets(tickets);

if (flag("--auto-resolve") && !agent.resolve) {
  console.error(
    `\n✗ ${agent.name} declares no resolver — --auto-resolve has nothing to run. Drop the flag, or give the agent a \`resolve\` in slice.config.ts.`,
  );
  process.exit(1);
}

console.log("");
// Every ticket's worktree shares a parent unless `worktreeDir` puts `{n}` in
// a directory name, so the first ticket's reading stands for the rest.
const freeAtStart = freeGbFor((tickets[0] as Ticket).id);
console.log(
  `  concurrency cap: ${maxParallel}${
    freeAtStart === null
      ? ""
      : ` · disk: ${gb(freeAtStart)} free where the worktrees go${
          minFreeDiskGb > 0
            ? `, nothing new prepped below ${minFreeDiskGb} GB (minFreeDiskGb)`
            : ""
        }`
  }`,
);
// Read now and every round after: a bump in the main checkout during a wave
// replaces the scripts every slice runs, but not this process's modules.
const azelfAtStart = installedVersion();
let azelfChangeNoted = false;
console.log(`  azelf: ${azelfAtStart}`);
console.log(
  `  note: ${maxParallel} slices means ${maxParallel} ${
    agent.name
  } sessions running at once${
    lockEnabled
      ? ", and more open while some wait for the DB lock: those take no slot"
      : ""
  }.`,
);
/**
 * A missing agent binary is fatal, and it is fatal HERE — before a single
 * worktree is created. The alternative is N prepped worktrees each opening a
 * terminal that prints "command not found" and exits, which reads as "the
 * sessions never came up" and sends you looking at the launcher.
 */
const agentProblem = agent.problem();
if (agentProblem) {
  console.error(`error: ${agentProblem}.`);
  console.error(
    "       nothing has been prepped. Fix the agent, or name another one in slice.config.ts.",
  );
  process.exit(1);
}
if (!agent.review("probe")) {
  console.log(
    `  agent: ${agent.name} — no headless mode, so the spec and standards reviews are SKIPPED; landing rests on the gates alone.`,
  );
} else {
  console.log(`  agent: ${agent.name}`);
}
if (defaultEffort) {
  console.log(
    `  effort: ${defaultEffort}, ${
      reviewEffort === defaultEffort ? "also" : reviewEffort
    } for reviews and the resolver; a label effort:<level> on a ticket wins, and a BLOCK raises it one level. Each slice is a line in ${EFFORT_RECORD}.`,
  );
  // Claude Code takes it over the flag, for every session and review.
  if (process.env.CLAUDE_CODE_EFFORT_LEVEL) {
    console.log(
      `  ⚠ CLAUDE_CODE_EFFORT_LEVEL=${process.env.CLAUDE_CODE_EFFORT_LEVEL} is set in this environment, and Claude Code takes it over --effort: unset it, or the levels above change nothing.`,
    );
  }
}
if (config.wrapCommand?.length) {
  console.log(`  wrapCommand: ${config.wrapCommand.join(" ")}`);
}
if (launcherProblem) {
  console.log(`  launcher: ${launcherProblem}.`);
  console.log(
    "            Falling back to manual: the command for each slice is printed for you to paste.",
  );
} else {
  console.log(
    `  launcher: ${launcher.name}${
      launcher.name === "manual"
        ? " — the command for each slice is printed for you to paste"
        : ""
    }`,
  );
}
if (autoLand) {
  console.log(
    "  --auto: a slice lands as soon as its session closes and the gates pass —",
  );
  console.log(
    "          no slice-done.sh needed. A session closed mid-ticket on a green",
  );
  console.log(
    "          intermediate commit will land half a ticket. The gates still run.",
  );
  console.log(
    "          Slices are also told to mark themselves done and exit (--self-land).",
  );
} else {
  console.log(
    "  sessions stop when they are finished and do not mark themselves done.",
  );
  console.log(
    `  run ./scripts/slice-done.sh inside a finished slice to release it; this then verifies it, lands it and pushes ${config.baseBranch} to origin.`,
  );
}
// Under --no-ci the gates line names the gates that run, and the line after
// it says what does not, with the consumer's own words for what goes missing.
const ciGates = config.gates.filter((g) => g.landOnly);
const landGates = noCi ? config.gates.filter((g) => !g.landOnly) : config.gates;
console.log(
  landGates.length
    ? `  gates before each land: ${landGates
        .map((g) => `\`${g.name}\``)
        .join(", ")}`
    : config.gates.length
      ? "  gates before each land: none in this run — every gate configured waits for CI."
      : "  gates: NONE configured — whatever is committed lands. See slice.config.ts.",
);
if (noCi && ciGates.length) {
  const one = ciGates.length === 1;
  const covered = ciGates.flatMap((g) =>
    g.covers ? [one ? g.covers : `\`${g.name}\`: ${g.covers}`] : [],
  );
  console.log(
    `  CI: OFF (--no-ci) — ${ciGates.map((g) => `\`${g.name}\``).join(", ")} ${
      one ? "does" : "do"
    } not run before a land. ${
      covered.length
        ? `${one ? "It also checks" : "They also check"}: ${covered.join(
            "; ",
          )}.`
        : "What it checks that the local gates do not goes unchecked; ciRuns({ covers }) would name it here."
    } Each land it would have judged is noted in .slice-reviews/${WITHOUT_CI}.`,
  );
} else if (noCi && !config.afterLandCi) {
  console.log(
    "  --no-ci: no gate here waits for CI — the flag changes nothing.",
  );
}
console.log(
  `  config: ${shownConfigPath}, read once at start — an edit reaches this run's gates when the run is started again.`,
);
// A prompt that names the parent file itself, instead of through {parent}, is
// sent as it is to a ticket with no parent, and slice-session.sh appends that
// there is none: consumer-b's German prompt told a session both. A warning and
// not a refusal, because it is wording, and a refusal would stop a running
// consumer at its next restart.
if (
  config.startPrompt.includes(".slice-parent.md") &&
  !config.startPrompt.includes("{parent}")
) {
  console.log(
    "  ⚠ startPrompt names .slice-parent.md but has no {parent}: a ticket without a parent spec is told both to read it and that it is not there. Move that sentence into startPromptParent and put {parent} where it was.",
  );
} else if (
  config.startPromptParent !== undefined &&
  !config.startPrompt.includes("{parent}")
) {
  console.log(
    "  ⚠ startPromptParent is set but startPrompt has no {parent}, so it is never used — put {parent} where the parent spec should be mentioned.",
  );
}
if (startCheck.length) {
  console.log(
    `  startCheck: ${startCheck.join(
      " ",
    )} — asked before a ticket gets its worktree; one it refuses waits, and is asked again each round.`,
  );
}
// origin's repository on GitHub, for afterLandCi. The URL as configured, as
// `gh -R` takes it; null when origin is not on GitHub, and nothing is read.
const ciRepo = config.afterLandCi
  ? ghRepoOf(
      run(["git", "config", "--get", "remote.origin.url"], {
        cwd: repoRoot,
        allowFail: true,
      }).out,
    )
  : null;
const ciDeadlineMinutes = config.afterLandCi?.deadlineMinutes ?? 30;
if (config.afterLandCi) {
  const named = config.afterLandCi.workflows.map((w) => `\`${w}\``).join(", ");
  console.log(
    noCi
      ? "  CI after each land: off (--no-ci) — each land is noted in .slice-reviews/landed-without-ci.md."
      : ciRepo
        ? `  CI after each land: ${named} on the landed SHA, read each round — a red one stops the landing.`
        : "  CI after each land: origin is not a GitHub repository — afterLandCi reads nothing.",
  );
}
if (config.afterLand?.length) {
  console.log(
    `  afterLand: ${config.afterLand.join(
      " ",
    )} — after every land, under the land lock; a failure stops the landing.`,
  );
}
console.log(
  reviewEnabled
    ? `  review: spec + standards before each land${
        reviewBlocks
          ? ", and a failing SPEC review blocks it (--no-review to disable)"
          : " — advisory only, a human already said done"
      }; plan-level review when the graph empties and two or more slices landed (findings exit 2).`
    : "  review: OFF — nothing reads the diff before it lands. --review to enable.",
);
if (lockEnabled) {
  console.log(
    `  ${dbLockStatusLine()} — ${config.exclusiveLockPaths.join(
      ", ",
    )}; a slice claims it before touching them, and parks if refused${
      config.exclusiveLockLabel
        ? `. Tickets labelled [${config.exclusiveLockLabel}] start one at a time`
        : ""
    }.`,
  );
}
console.log(
  !agent.resolve
    ? `  conflicts: ${agent.name} declares no resolver — a rebase conflict parks, as before.`
    : !autoResolve
      ? "  conflicts: --no-auto-resolve — a rebase conflict parks without offering [a]."
      : autoLand
        ? "  conflicts: a failed rebase is handed to the agent, then re-verified (rebased, clean, no markers) and gated. --no-auto-resolve to opt out."
        : resolveUnasked
          ? reviewEnabled
            ? "  conflicts: --auto-resolve — a failed rebase is handed to the agent, re-verified and gated; the spec review blocks a slice that was resolved."
            : "  conflicts: --auto-resolve — a failed rebase is handed to the agent, re-verified and gated. Review is OFF: the gates are the only check on a resolution."
          : "  conflicts: a failed rebase offers [a] — the agent resolves it, and the result is re-verified and gated.",
);

if (!assumeYes) {
  const answer = ask("\nproceed? [y/N]") ?? "";
  if (!/^y(es)?$/i.test(answer.trim())) {
    console.log("stopped.");
    process.exit(0);
  }
}

// Captured before the first land, so the plan-level review at the end can diff
// everything THIS run produced, however many slices that turned out to be.
const planBase = run(["git", "rev-parse", baseBranch]).out.trim();

// A retry request is for a run's `parked`, and this run's starts empty — so a
// marker left over from before it would only un-park this run's first failure
// for nothing. This run's tickets only: another dispatcher may own the rest.
for (const t of tickets) {
  rmSync(join(worktreeFor(t.id), RETRY_MARKER), { force: true });
  rmSync(join(commonDir(), `azelf-retry-${t.id}`), { force: true });
  // Sessions that went on after an earlier run was stopped. This run tries each
  // ticket again, as it does one that run had parked.
  if (hasWorktree(t.id) && leftTooOften(t.id)) {
    restartUnfinishedCount(worktreeFor(t.id));
  }
  if (hasWorktree(t.id) && crashedTooOften(t.id)) {
    setCrashCount(worktreeFor(t.id), 0);
  }
  // Throwaway worktrees a crashed run left behind.
  removeThrowaway(baseTestDir(t.id));
  removeThrowaway(baseGateDir(t.id));
}

// Lands an earlier process pushed and never finished: a dispatcher killed with
// its terminal mid-cleanup left its ticket open, and the next run prepped it
// again (consumer-a, 2026-10-08). This run's tickets are finished here, by the
// same script, before anything starts; another run's are only named.
for (const file of readdirSync(commonDir())) {
  const id = /^azelf-landed-(.+)\.txt$/.exec(file)?.[1];
  if (!id || !isTicketId(id)) continue;
  const t = tickets.find((o) => o.id === id);
  if (!t) {
    console.log(
      `  ${ref(
        id,
      )}: its land was interrupted after the push — ./scripts/slice-land.sh ${id} finishes it`,
    );
    continue;
  }
  console.log(
    `\n  ${ref(id)}: its land was interrupted after the push — finishing it …`,
  );
  const used = effortLine(id, "landed");
  const { ok, status } = run(["./scripts/slice-land.sh", id, "--end-session"], {
    inherit: true,
    allowFail: true,
  });
  // Exit 3 finished the land and then failed its afterLand: landed, and the
  // first round stops before landing anything else.
  const finished = ok || status === LAND_AFTER_FAILED;
  if (status === LAND_AFTER_FAILED) afterLandFailed(id);
  if (finished) recordEffort(used, true);
  // No record left means the ticket closed. A record and a zero exit means the
  // close failed, and the dispatcher's own retry takes it from there. A
  // non-zero exit is a refusal (origin lacks what the record says landed): the
  // ticket stays open, and the record keeps it from starting.
  if (!hasLandRecord(id)) {
    t.open = false;
  } else if (finished) {
    t.open = false;
    closePending.set(id, { said: false });
  }
}

/**
 * Said once, the first round the installed azelf differs from the one this
 * run started with. The dispatcher keeps its own code, but the sessions,
 * lands and `slice-done.sh` it runs from then on come from the shims, which
 * resolve to the new install. A warning only: the shims pin one version per
 * wave on purpose, and giving a wave its own copy of azelf is a bigger change
 * than the harm seen so far. Restarting between lands is what ends the mix.
 */
function noteAzelfChange(): void {
  if (azelfChangeNoted) return;
  const now = installedVersion();
  if (now === azelfAtStart || now === "unknown") return;
  azelfChangeNoted = true;
  console.log(
    `\n  azelf changed under this run: ${azelfAtStart} → ${now}. This dispatcher is still running ${azelfAtStart}; the sessions and lands it starts run ${now} from now on. Restart it (the same command) when nothing is landing.`,
  );
}

/**
 * Said each time the config file changes after the run read it. The config is
 * imported once and never again: it holds functions (gates with closures, the
 * tracker, the launcher), and half a reload is a state nobody tests. The
 * scripts this run starts read it afresh, so for as long as it runs the two
 * disagree. On consumer-b `ciRuns` was commented out mid-run to turn CI off;
 * the edit did nothing until a restart, and nothing said so. Said again only
 * after a further change.
 */
function noteConfigChange(): void {
  const now = mtimeOf(configPath);
  if (now === null || now === configSeenAt) return;
  configSeenAt = now;
  console.log(
    `\n  ${shownConfigPath} changed at ${clock(
      now,
    )}, after this run started. This run keeps the config it started with, gates included; slice-land.sh and the sessions' own azelf gates read the new one. To apply the change here: stop this run with Ctrl-C when nothing is landing, then\n\n    ${resumeCommand()}`,
  );
}

let round = 0;
// What the plan-level review found, for the run's last line and exit code.
let planReview: PlanReview | null = null;
// The round line last printed, without its round number, and when.
let lastRoundLine = "";
let lastRoundLineAt = 0;
// The exclusiveLockLabel line last printed, so a long wait says it once.
let lastLabelLine = "";
// The DB lock block last printed, without its round number, and when. Empty
// once the lock is seen free, which is also when "DB lock free" is said.
let lastLockBlock = "";
let lastLockBlockAt = 0;
// Set when the run stopped on an error rather than finishing or parking: the
// ending prints the resume command for it too.
let stoppedOnError = false;

/**
 * A land went through and the base needs a person (`baseFailed`): stop before
 * the next land goes on top of it. Not `stopOnError`, because nothing is
 * wrong with the run — sessions keep working in their tabs, and the same
 * command picks it up once the base is fixed. True when it stopped.
 */
function stopForBase(): boolean {
  if (!baseFailed) return false;
  console.log(
    `\n  stopping: ${
      baseFailed.why
    }. It stays landed and closed; nothing else lands until ${baseBranch} has been looked at. Sessions still running keep working. Fix ${baseBranch}, then pick the run up again:\n\n    ${resumeCommand()}`,
  );
  process.exitCode = 1;
  return true;
}

/** gh, for reading CI after a land: bounded, so a hung call cannot hold a round. */
const ghExec = (cmd: string[], cwd: string) =>
  run(cmd, { cwd, allowFail: true, timeoutMs: 60_000 });

/**
 * Read the CI on the base for every land still being watched: one `gh run
 * list` per watch, and more only for a run that failed or was cancelled.
 * Prints a watch's progress when it changes and each answer once. A red run
 * sets `baseFailed`, and the caller stops.
 */
function lookAtLandedCi(): void {
  if (!config.afterLandCi || !ciRepo) return;
  for (const w of ciWatches) {
    if (w.done) continue;
    lookAtWatch(w, config.afterLandCi.workflows, ciRepo);
    if (baseFailed) return;
  }
}

function lookAtWatch(w: CiWatch, workflows: string[], repo: string): void {
  const short = w.sha.slice(0, 7);
  const prefix = `CI on ${baseBranch} at ${short} (${ref(w.id)}'s land)`;
  const listed = listRuns(ghExec, repoRoot, repo, w.sha, baseBranch);
  if ("error" in listed) w.lastError = listed.error;
  const newest = newestPerWorkflow(
    "runs" in listed ? listed.runs : [],
    workflows,
    0,
  );
  const late = Date.now() >= w.deadline;
  const minutes = `${ciDeadlineMinutes} minute${
    ciDeadlineMinutes === 1 ? "" : "s"
  }`;
  /** What is left without a verdict in this look, by why: one note each. */
  const unchecked = new Map<string, string[]>();
  const leave = (wf: string, word: string, why?: string) => {
    w.settled.set(wf, word);
    if (why) unchecked.set(why, [...(unchecked.get(why) ?? []), wf]);
  };
  /** The state of a workflow still open, for the progress line. */
  const open = new Map<string, string>();

  for (const wf of workflows) {
    if (w.settled.has(wf)) continue;
    const r = newest.get(wf);
    if (!r || r.status !== "completed") {
      if (!late) {
        open.set(wf, r ? "running" : "not started yet");
        continue;
      }
      if (r) {
        console.log(
          `  ${prefix}: \`${wf}\` still running after ${minutes} — not waited for`,
        );
        leave(wf, "not waited for", `still running after ${minutes}`);
        continue;
      }
      const gh = w.lastError?.at(-1);
      console.log(
        `  ${prefix}: no \`${wf}\` run after ${minutes} — not checked (does it run on a push to ${baseBranch}?)${
          gh ? `; gh said: ${gh}` : ""
        }`,
      );
      leave(wf, "not checked", `no run on ${baseBranch} after ${minutes}`);
      continue;
    }
    if (r.conclusion === "success") {
      w.settled.set(wf, "passed");
      continue;
    }
    if (r.conclusion === "cancelled") {
      cancelledOnBase(w, wf, prefix, leave);
      continue;
    }
    const notStarted = whyNotStarted(ghExec, repoRoot, repo, r);
    if (notStarted === null) {
      console.log(
        `  ✗ ${prefix}: \`${wf}\` ended in ${r.conclusion} — ${r.url}`,
      );
      const onTop = ciWatches
        .slice(ciWatches.indexOf(w) + 1)
        .map((o) => ref(o.id));
      baseFailed ??= {
        id: w.id,
        why: `${ref(
          w.id,
        )} landed, and CI \`${wf}\` is red on ${baseBranch} at ${short} after it${
          onTop.length
            ? `; ${onTop.join(
                ", ",
              )} landed on top of it before the result came in`
            : ""
        }`,
      };
      w.done = true;
      return;
    }
    console.log(
      `  ${prefix}: \`${wf}\` did not start — GitHub: "${notStarted}"`,
    );
    leave(wf, "did not start", "did not start");
  }

  for (const [why, wfs] of unchecked) {
    noteWithoutCi(w.id, w.sha, `CI on ${baseBranch}: ${wfs.join(", ")}`, why);
  }
  const done = workflows.every((wf) => w.settled.has(wf));
  if (done) w.done = true;
  // All green in one line. Otherwise each workflow's state, when it changed:
  // the lines above said why one has no verdict, and this says where all of
  // them stand, the last time too.
  const line =
    done && workflows.every((wf) => w.settled.get(wf) === "passed")
      ? `${workflows.map((wf) => `\`${wf}\``).join(", ")} passed`
      : workflows
          .map((wf) => `\`${wf}\` ${w.settled.get(wf) ?? open.get(wf)}`)
          .join(", ");
  // One workflow that ended without a verdict has said so in its own line.
  const repeats = done && workflows.length === 1 && !line.endsWith(" passed");
  if (line !== w.said && !repeats) {
    console.log(`  ${prefix}: ${line}`);
    w.said = line;
  }
}

/**
 * A run on the base that was cancelled. consumer-b's tests cancel the run in
 * progress on main when a newer push comes, so a land of this run after this
 * one judges it with its own run. One by someone else leaves it to the next
 * run on the base, which this run does not watch. Cancelled with nothing
 * after it, someone cancelled it by hand, and nothing judged the land.
 */
function cancelledOnBase(
  w: CiWatch,
  wf: string,
  prefix: string,
  leave: (wf: string, word: string, why?: string) => void,
): void {
  const next = ciWatches[ciWatches.indexOf(w) + 1];
  if (next) {
    console.log(
      `  ${prefix}: \`${wf}\` was cancelled by a newer push — judged with ${ref(
        next.id,
      )}'s land at ${next.sha.slice(0, 7)}`,
    );
    leave(wf, `judged with ${ref(next.id)}'s land`);
    return;
  }
  const remote = run(
    ["git", "ls-remote", "origin", `refs/heads/${baseBranch}`],
    {
      cwd: repoRoot,
      allowFail: true,
      timeoutMs: 60_000,
    },
  );
  const head = remote.ok ? remote.out.trim().split(/\s/)[0] ?? "" : "";
  if (/^[0-9a-f]{40}$/.test(head) && head !== w.sha) {
    console.log(
      `  ${prefix}: \`${wf}\` was cancelled, and ${baseBranch} has moved past it (now ${head.slice(
        0,
        7,
      )}) — the next run on ${baseBranch} decides`,
    );
    leave(wf, `left to the next run on ${baseBranch}`);
    return;
  }
  console.log(
    `  ${prefix}: \`${wf}\` was cancelled, and nothing after it judges it — not checked`,
  );
  leave(wf, "cancelled", `cancelled on ${baseBranch}`);
}

/**
 * Before the run's last word: the lands whose CI on the base is still open
 * are waited for, each up to its deadline, so the last land of a run is read
 * like the others. Not after a stop, which a person reads now: a signal, an
 * error, `[q]`, or a base already failed. A second look waits a pause of at
 * most 20 seconds; a stop signal ends the wait.
 */
async function waitForLandedCi(): Promise<void> {
  const open = () => ciWatches.filter((w) => !w.done);
  if (
    !open().length ||
    stoppedBy ||
    stoppedOnError ||
    stopRequested ||
    baseFailed
  ) {
    return;
  }
  const until = Math.max(...open().map((w) => w.deadline));
  console.log(
    `\n  waiting for CI on ${baseBranch} for ${open()
      .map((w) => ref(w.id))
      .join(", ")} (at most ${Math.max(
      1,
      Math.ceil((until - Date.now()) / 60_000),
    )} min) …`,
  );
  const pause = Math.min(intervalMs, 20_000);
  for (;;) {
    lookAtLandedCi();
    if (!open().length || baseFailed || stoppedBy) break;
    await new Promise<void>((r) => {
      if (stoppedBy) return r();
      const timer = setTimeout(r, pause);
      wakeFromSleep = () => {
        clearTimeout(timer);
        r();
      };
    });
    wakeFromSleep = null;
  }
  // A stop signal ended the wait: what was not read is said, with where to
  // read it.
  for (const w of open()) {
    console.log(
      `  not waited for: CI on ${baseBranch} for ${ref(
        w.id,
      )}'s land — ${listRunsArgv(ciRepo ?? "", w.sha, baseBranch).join(
        " ",
      )} shows it`,
    );
  }
  // Set by the looks above, which the narrowing at the top cannot see.
  const failed = baseFailed as BaseFailure | null;
  if (failed) {
    console.log(
      `\n  ${failed.why}. It stays landed and closed; look at ${baseBranch} before anything else lands on it.`,
    );
    process.exitCode = 1;
  }
}

/**
 * The run cannot go on, and slices may still be running: say so, name them,
 * and leave through the normal ending, which prints what is left and the
 * command that picks the run up. A restart adopts live sessions as they are.
 * Shared by a round that threw and by a tracker that stopped answering.
 */
function stopOnError(why: string): void {
  console.log(`\n✗ the dispatcher stopped in round ${round}: ${why}`);
  const live = tickets.filter((t) => t.open && occupied(t.id));
  if (live.length) {
    console.log(
      `  still running, with nothing to land them: ${live
        .map((t) => ref(t.id))
        .join(" ")}`,
    );
  }
  stoppedOnError = true;
  process.exitCode = 1;
}

/**
 * `caffeinate -is -w <this pid>` while the run lasts, on macOS, unless
 * `keepAwake: false` (slice-config-types.ts says why). `-w` ends it
 * with this process, however this process ends. Not for `--once`, which is
 * over in a round. A Mac without the binary runs as it did, without the line.
 */
function keepMacAwake(): void {
  if (config.keepAwake === false || once || process.platform !== "darwin") {
    return;
  }
  const bin = "/usr/bin/caffeinate";
  if (!existsSync(bin)) return;
  spawn(bin, ["-is", "-w", String(process.pid)], { stdio: "ignore" })
    .on("error", () => {})
    .unref();
  console.log(
    "\n  keeping this Mac awake while the run lasts (caffeinate; keepAwake: false in slice.config.ts turns it off)",
  );
}

keepMacAwake();

/**
 * Whether this Mac runs on its battery: `pmset -g batt` says "Now drawing
 * from 'Battery Power'". Null when that cannot be told: not macOS, no
 * `pmset`, an answer this does not read. Through PATH, so a test can stand in.
 */
function onBattery(): boolean | null {
  if (process.platform !== "darwin") return null;
  const r = run(["pmset", "-g", "batt"], { allowFail: true });
  if (!r.ok) return null;
  const m = r.out.match(/Now drawing from '([^']+)'/);
  return m ? m[1] === "Battery Power" : null;
}

/** The last answer `onBattery` gave that was not null. */
let wasOnBattery: boolean | null = null;

/**
 * On battery a closed lid puts the Mac to sleep, whatever `caffeinate` holds:
 * its `-s` holds only on mains power, `-i` only against idle sleep. On
 * consumer-b the lid was closed on battery during #227's evening, the Mac
 * only DarkWaked for hours, and the run said nothing, before or after. So
 * say it at the start and at each change to battery, and once only: a run on
 * battery all evening hears it once. With `keepAwake: false` too, because
 * the lid sleeps either way. Not for `--once`, which is over in a round.
 */
function noteBattery(): void {
  if (once) return;
  const now = onBattery();
  if (now === null) return;
  if (now && wasOnBattery !== true) {
    console.log(
      "\n  on battery: closing the lid puts this Mac to sleep, caffeinate or not, and the run and its sessions pause until it wakes. Keep the lid open, or plug it in.",
    );
  }
  wasOnBattery = now;
}

noteBattery();

/**
 * Say that the wait from `from` to `to`, meant to last `pause`, held a sleep, when it did. A sleeping
 * Mac pauses the run and every session in it, and nothing said so: on
 * consumer-b a night of DarkWakes left a log that read as a run doing
 * nothing. One line per wake, which for such a night is the evidence.
 */
function noteSleep(from: number, to: number, pause: number): void {
  const gap = to - from - pause;
  if (gap < sleepGapMs) return;
  wokeAt = to;
  console.log(
    `\n  this Mac was asleep, or this run was stopped, for about ${aboutLong(
      gap,
    )} between ${clock(from)} and ${clock(
      to,
    )}; the run was paused, and so were its sessions`,
  );
}

// Around the loop, so a round that throws ends it the way the stops inside it
// do. A plan-time error is left to throw: nothing had started.
watchSignals(true);
try {
  for (;;) {
    if (stoppedBy) break;
    round += 1;
    sessionAnswers.clear();
    processTable = null;
    startingAnswers.clear();
    noteAzelfChange();
    noteConfigChange();
    if (round > 1) {
      noteBattery();
      const { failed, allFailed } = refreshOpenState(tickets);
      const outage = noteUnreadable(failed, allFailed);
      if (outage) {
        stopOnError(outage);
        break;
      }
      retryCloses();
      unparkClosed(tickets);
    }
    noteDrain(tickets);
    if (round > 1 && parentId !== undefined && !draining) {
      joinChildren(parentId);
    }
    // One labelled while the last slice landed. The run is not complete then.
    if (
      draining &&
      parentId !== undefined &&
      round > 1 &&
      !tickets.some((t) => t.open)
    ) {
      joinChildren(parentId);
    }
    notePaused(tickets);
    dropRefused(tickets);

    const remaining = tickets.filter((t) => t.open);
    if (remaining.length === 0) {
      console.log(
        parentId === undefined
          ? "\n✓ every ticket closed — plan complete."
          : `\n✓ every ticket under ${ref(
              parentId,
            )} closed — plan complete (a child labelled after this needs a new run).`,
      );
      planReview = reviewPlan(tickets, planBase);
      break;
    }

    // Before the overlap report and the lands, so both work from what origin
    // has. Round 1 was synced at the start.
    if (round > 1) syncBaseWithOrigin();
    reportOverlaps(tickets);
    noteHolds(tickets);
    noteHandWork(tickets);
    noteFinished(tickets);
    noteApiErrors(tickets);
    noteQuiet(tickets);
    if (round === 1) noteRunMode(tickets);

    // Land before launching, so a slot freed this round is refilled this round.
    // One per round: every land fast-forwards the same master in the same main
    // worktree, so they cannot be done concurrently.
    // Before the land too: a land finished at startup may have failed its
    // afterLand already, and a land's CI on the base may have come back red.
    lookAtLandedCi();
    if (stopForBase()) break;
    noteFirst(tickets);
    noteUps(tickets);
    noteLasting(tickets);
    // Who has a slot is read before who is finished: one that finishes between the
    // two is in both, and none is in neither.
    const inSlot = tickets.filter(
      (t) =>
        t.open && hasWorktree(t.id) && !lockIdle.has(t.id) && occupied(t.id),
    );
    const finished = tickets.filter((t) => awaitingLand(t, isParked));
    /**
     * The slices that had a slot then and have finished since. This round does not
     * land them, and used to give their slots away: to the next ticket that could
     * start, ahead of one that waited for just that land. So the slot waits, and the
     * next round comes at once. That one finds the slice in `finished`, and whatever
     * becomes of the land, its slot is free then.
     */
    const finishedSince = (): Ticket[] =>
      autoLand && !once
        ? inSlot.filter(
            (t) =>
              !finished.includes(t) && awaitingLand(t, (id) => parked.has(id)),
          )
        : [];
    // It is not waiting any more: closed, held, or back in a session.
    if (!finished.some((t) => t.id === gateSlotWait)) gateSlotWait = null;
    let landTried = false;
    if (finished.length) {
      const next = landOrder(finished)[0] as Ticket;
      const reserved = reserveLand(next);
      const mayLand = reserved && takeGateSlot(next.id);
      // Another run on this repo may get a slot first.
      if (reserved && !mayLand) releaseLand();
      // The line after the two: a wait is said once, and this would repeat
      // every round of it.
      if (mayLand) {
        console.log(
          `\n[round ${round}] ${finished.length} marked done — landing one`,
        );
        retriedFor.delete(next.id);
        landOrderSaid = "";
        landTried = true;
        // Again, for a session that came up and finished after the look above: the
        // land takes the worktree, and with it what says so.
        if (autoLand) {
          noteUps([next]);
          noteLasting([next]);
        }
        try {
          tryLand(next);
        } finally {
          giveGateSlot();
          releaseLand();
        }
      }
    }
    if (stopForBase()) break;

    if (stopRequested) {
      console.log(
        "\n  stopping at your request. Nothing has been left half-landed.",
      );
      break;
    }
    // Before anything is launched: a stop that arrived during the land, or
    // was noted by a child that died of it, opens no new tab.
    if (stoppedBy) break;

    // The DB lock, read once per round. A held lock no longer stops the wave:
    // it used to ("DB lock held — not starting anything"), and on consumer-a
    // that turned one holder into a run that started nothing and said so once.
    // The claim protocol makes starting safe — a slice that needs the lock is
    // refused at `db-lock.sh claim`, exits, and is parked here until the lock
    // frees — so the only tickets held back are the ones that already tried.
    // The holder text is printed whole, indented, because it can be more than
    // a name: when worktrees are dirty with no claim it carries the diagnosis.
    // Like the round line, it is printed when it changes or on the heartbeat:
    // one holder used to fill 28 rounds with the same block. "DB lock free"
    // then says when it ended, which silence otherwise would have to.
    const holder = dbLockHolder();
    const lockParked = tickets.filter(
      (t) => t.open && holder !== "" && waitsOnLock(t.id),
    );
    if (holder) {
      const lockBlock = `DB lock held by:\n${holder
        .split("\n")
        .map((l) => `    ${l}`)
        .join("\n")}${
        lockParked.length
          ? `\n  waiting for it: ${lockParked
              .map((t) => ref(t.id))
              .join(", ")} — relaunched when it frees`
          : ""
      }`;
      if (
        lockBlock !== lastLockBlock ||
        Date.now() - lastLockBlockAt >= heartbeatMs
      ) {
        console.log(`\n[round ${round}] ${lockBlock}`);
        lastLockBlock = lockBlock;
        lastLockBlockAt = Date.now();
      }
    } else if (lastLockBlock) {
      console.log(`\n[round ${round}] DB lock free`);
      lastLockBlock = "";
    }
    wakeLockWaiters(tickets, holder);
    // The land above may have been slept through. Every limit looks for itself
    // (`awakeSince`), but one that is asked hours later would take that for the wake.
    lookForSleep();
    restartCutOff(tickets);
    noteStarts(tickets);
    noteCrashes(tickets);
    noteUnfinished(tickets, holder !== "");

    const up = tickets.filter((t) => t.open && occupied(t.id));
    // Below zero when the lock has just freed: the sessions that waited on it
    // count again, beside those that started meanwhile. None is ended for that,
    // and nothing starts until enough of them are over.
    const onLock = idleOnLock(tickets, holder);
    lockIdle = onLock;
    const toLandFirst = finishedSince().filter((t) => !up.includes(t));
    const free =
      maxParallel -
      up.filter((t) => !onLock.has(t.id)).length -
      toLandFirst.length;
    // The land above can have taken long enough for someone to ask.
    noteDrain(tickets);
    noteFirst(tickets);
    // What this round has tried to prep, and what of it is ready to be opened.
    // Only the second takes a slot: a ticket whose prep always failed took one in
    // every round, and with --max 1 the next ticket was never tried.
    const tried = new Set<TicketId>();
    const prepped: TicketId[] = [];
    // While no session comes up at all, or none lasts, one try per window and not one
    // per slot. Asked each time, because a prep that fails can be what shows it.
    const slots = () =>
      startsFail()
        ? Math.min(free, startsMayTry() && !tryIsOpen(tickets) ? 1 : 0)
        : free;
    const slotsLeft = () => Math.max(0, slots() - prepped.length);
    const readSinceLand = new Set<TicketId>();
    // What `startCheck` was asked about this round, and what it could not be.
    const asked = new Set<TicketId>();
    const unasked = new Set<TicketId>();
    /**
     * What to ask `startCheck` about now: the new tickets in the free slots, and
     * the ones it refused before that nothing else holds, whatever slots are free.
     */
    const toAsk = (ready: Ticket[]): TicketId[] => {
      if (startCheck.length === 0) return [];
      const inSlots = ready
        .slice(0, slotsLeft())
        .filter((t) => !hasWorktree(t.id));
      const again = tickets.filter(
        (t) =>
          refused.has(t.id) &&
          !occupied(t.id) &&
          mayStart(t, tickets, holder !== "") &&
          !(t.exclusive && exclusiveInFlight(tickets)),
      );
      return [...inSlots, ...again]
        .map((t) => t.id)
        .filter((id) => !asked.has(id));
    };
    /** What can start and was not tried yet, by the list as it is now. */
    const startable = (): Ticket[] => {
      // Again after each answer: a ticket that is refused gives its slot to one
      // that was not asked yet.
      for (;;) {
        const ready = notYetAsked();
        const ids = toAsk(ready);
        if (ids.length === 0) return ready;
        if (stoppedBy) return [];
        for (const id of ids) asked.add(id);
        for (const id of noteStartCheck(ids)) unasked.add(id);
      }
    };
    /** The same, before `startCheck` is asked about what is in it. */
    const notYetAsked = (): Ticket[] => {
      const left = () =>
        inTryOrder(runnable(tickets, holder !== "", tried)).filter(
          (t) => !unasked.has(t.id) && !nextRoundSays(t.id),
        );
      let ready = left();
      // A land takes as long as its gates and its review do, so the labels read
      // at the top of this round are old by now. Read again for what is about to
      // start, and only then. One that turns out paused gives its slot to a ticket
      // whose label is just as old, so this goes on until every ticket in the
      // free slots has been read since the land.
      if (landTried && slotsLeft() > 0) {
        const nextUnread = () =>
          ready
            .slice(0, slotsLeft())
            .find((t) => !readSinceLand.has(t.id) && !hasWorktree(t.id));
        for (let t = nextUnread(); t !== undefined; t = nextUnread()) {
          readSinceLand.add(t.id);
          try {
            readAgain(t);
          } catch {
            // Its last state stands, as in refreshOpenState.
          }
          notePaused(tickets);
          dropRefused(tickets);
          ready = left();
        }
      }
      return ready;
    };
    const ready = startable();
    // A stop that arrived while `startCheck` was asked, as above.
    if (stoppedBy) break;
    for (const id of failingSince.keys()) {
      if (!asked.has(id)) failingSince.delete(id);
    }
    // Nothing the run could still start: what was not asked is asked next round,
    // and so is what the check failed for, until that has lasted too long.
    const nothingToStart =
      ready.length === 0 && unasked.size === 0 && !awaitsStartCheck();

    // Once when it changes: a label wait lasts as long as a whole slice does.
    const flying = exclusiveInFlight(tickets);
    const labelWaiting = flying
      ? tickets.filter(
          (t) =>
            t.open &&
            t.exclusive &&
            t.id !== flying.id &&
            !paused.has(t.id) &&
            !refused.has(t.id),
        )
      : [];
    const labelLine = labelWaiting.length
      ? `[${config.exclusiveLockLabel}] one at a time: ${ref(
          (flying as Ticket).id,
        )} in flight; waiting on it: ${labelWaiting
          .map((t) => ref(t.id))
          .join(", ")}`
      : "";
    if (labelLine && labelLine !== lastLabelLine) {
      console.log(`\n[round ${round}] ${labelLine}`);
    }
    lastLabelLine = labelLine;

    // Below minFreeDiskGb, a slice that needs a NEW worktree waits. A relaunch
    // reuses its worktree, costs next to nothing on disk, and leads to a land,
    // which is what frees space, so it is never held, and `runnable` puts it
    // first, so a held one takes no slot from it. The first new one is checked
    // before the round's line, so a held round does not announce starts it will
    // not make.
    const wanted = ready.slice(0, slotsLeft());
    const isNew = (t: Ticket) => !hasWorktree(t.id);
    const firstNew = wanted.find(isNew);
    let room = firstNew === undefined || roomToPrep(firstNew.id);
    let heldOnDisk = room ? [] : wanted.filter(isNew);
    // The same for a base whose lockfile does not match.
    const heldOnBase = firstNew !== undefined && room && baseHoldsStarts();
    let starting = wanted.filter(
      (t) => !heldOnDisk.includes(t) && !(heldOnBase && isNew(t)),
    );
    /** Gives the free slots out again, and says so when that changes who is next. */
    const giveOutAgain = (before: Ticket[], onlyRead = false) => {
      starting = startable()
        .filter((o) => !onlyRead || !unreadable.has(o.id) || before.includes(o))
        .slice(0, slotsLeft())
        .filter((o) => !isNew(o) || (room && !baseHoldsStarts()));
      if (starting.some((o, i) => o !== before[i])) {
        console.log(
          `[round ${round}] starting ${starting
            .map((o) => ref(o.id))
            .join(", ")} next`,
        );
      }
    };

    if (starting.length > 0) {
      console.log(
        `\n[round ${round}] starting ${starting
          .map((t) => `${ref(t.id)}`)
          .join(", ")}`,
      );
      for (let t = starting.shift(); t !== undefined; t = starting.shift()) {
        // Serially, on purpose: concurrent `git worktree add` against one repo
        // contends on ref locks, and parallel `bun install`s are a pointless
        // spike. A failure here is reported and skipped, never fatal — the
        // other slices in this wave should still start.
        //
        // The disk is read again before every new worktree: the one before it
        // took its share.
        const fresh = isNew(t);
        // As is the request to drain: the prep before this one took its time.
        if (fresh) {
          noteDrain(tickets);
          if (draining) continue;
          // The slots left were given out by the old order, so they are given
          // out again. In this round: `--once` has no other.
          if (noteFirst(tickets)) {
            heldOnDisk = [];
            giveOutAgain([t, ...starting]);
            continue;
          }
        }
        if (fresh && !(room && roomToPrep(t.id))) {
          room = false;
          heldOnDisk.push(t);
          continue;
        }
        tried.add(t.id);
        lastTryAt = Date.now();
        const madeBranch = !hasRef(`refs/heads/${branchFor(t.id)}`);
        console.log(`  prepping ${ref(t.id)} …`);
        const { ok, status } = run(
          [
            "./scripts/slice-session.sh",
            t.id,
            ...flagsFor(t.id),
            "--prep-only",
            "--dispatched",
          ],
          { inherit: true, allowFail: true },
        );
        if (ok) {
          startAtEffort(t.id);
          prepped.push(t.id);
          continue;
        }
        if (fresh) removeHalfPrepped(t.id, madeBranch);
        // A person stopped it, and with it the round.
        if (stoppedBy) {
          prepSaid(commonDir(), t.id);
          break;
        }
        // Refused because the ticket has a session: no failed start of its own.
        const session = liveSession(t.id);
        if (session !== null) {
          prepSaid(commonDir(), t.id);
          console.log(
            `  ${ref(
              t.id,
            )} was started by hand meanwhile (pid ${session}) — leaving it to that session`,
          );
          giveOutAgain(starting);
          continue;
        }
        // Running out of space is the usual way a prep fails partway, and says
        // so only in `bun install`'s output, which went straight to the
        // terminal. The disk is read instead: below the floor, the rest of this
        // round's new worktrees wait, and so does every round after it until a
        // land frees space. That is what stops the retries, so neither this one nor
        // one that failed over the base's lockfile is the ticket's failure.
        if (!roomToPrep(t.id)) {
          room = false;
          prepSaid(commonDir(), t.id);
          console.log(`  ! ${ref(t.id)} failed to prep — skipping this round`);
        } else if (status === PREP_BASE_STALE) {
          prepSaid(commonDir(), t.id);
          noteBaseStale();
        } else {
          prepFailed(t, status);
        }
        // Of a ticket the tracker does not answer for, the slot goes to one it does
        // answer for. The next one in the same outage would fail the same way, after
        // its own wait for the tracker.
        giveOutAgain(starting, unreadable.has(t.id));
      }
      if (prepped.length) {
        openSessions(prepped);
      }
    }

    if (once) {
      console.log("\n--once: stopping here.");
      break;
    }

    // Only when its counts change, or once a heartbeat. Counted from the
    // tickets as they are now, after this round's land and launches, so a
    // ticket that just landed is not "open" and a slice that is done and
    // waiting its turn is not "blocked". `to land`, `queued` and `waiting on
    // a human` print only when they are not zero: a line with none of them
    // reads word for word as it always did, so a watcher that matches it keeps
    // working. A ticket waiting on a person is counted there and not as
    // blocked, even when its blocker is open: what it waits for is the person.
    // A paused ticket is counted as that and nothing else, `open` included, and
    // so is one that `startCheck` refused, apart from one it failed for: the first
    // lacks something, and for the second it is the check that needs a look.
    // `waiting for the lock` too prints only when it is not zero: the live
    // sessions that take no slot (`idleOnLock`), whatever else they said.
    const openNow = tickets.filter(
      (t) => t.open && !paused.has(t.id) && !refused.has(t.id),
    );
    const pausedNow = tickets.filter((t) => t.open && paused.has(t.id));
    const refusedNow = tickets.filter((t) => t.open && refused.has(t.id));
    const checkFails = refusedNow.filter(
      (t) => refused.get(t.id)?.kind === "failed",
    ).length;
    const checkSaidNo = refusedNow.length - checkFails;
    const stillOpen = new Set(tickets.filter((t) => t.open).map((t) => t.id));
    const waiting = waitingOnHuman(tickets);
    const onHuman = openNow.filter(
      (t) =>
        !occupied(t.id) &&
        !parked.has(t.id) &&
        !holds.has(t.id) &&
        waiting.has(t.id),
    );
    // Counted once, as held, unless a session or a park already counts it.
    const heldIdle = openNow.filter(
      (t) => holds.has(t.id) && !occupied(t.id) && !parked.has(t.id),
    );
    const held = openNow.filter((t) => holds.has(t.id)).length;
    const waitingOnLock = openNow.filter(
      (t) => occupied(t.id) && onLock.has(t.id),
    );
    // A live session whose turn is over is waiting for a person, not running:
    // its report is in its worktree, and slice-done.sh there lands it.
    const waitingOnYou = openNow.filter(
      (t) =>
        occupied(t.id) && !onLock.has(t.id) && waitingForYou(t.id) !== null,
    );
    // Live, with no sign of work for quietAfterMinutes: said by noteQuiet,
    // and not counted as running, which is what it was for 1.5 hours once.
    const quiet = openNow.filter(
      (t) =>
        occupied(t.id) &&
        !onLock.has(t.id) &&
        quietSince.has(t.id) &&
        !waitingOnYou.includes(t),
    );
    const running = openNow.filter(
      (t) =>
        occupied(t.id) &&
        !onLock.has(t.id) &&
        !waitingOnYou.includes(t) &&
        !quiet.includes(t),
    );
    const toLand = openNow.filter(
      (t) => !occupied(t.id) && awaitingLand(t, (id) => parked.has(id)),
    );
    const blocked = openNow.filter(
      (t) =>
        !occupied(t.id) &&
        !parked.has(t.id) &&
        !holds.has(t.id) &&
        !waiting.has(t.id) &&
        (t.foreignBlockers.length > 0 ||
          t.blockedBy.some((b) => stillOpen.has(b))),
    );
    const queued =
      openNow.length -
      running.length -
      quiet.length -
      waitingOnLock.length -
      waitingOnYou.length -
      toLand.length -
      blocked.length -
      onHuman.length -
      heldIdle.length -
      openNow.filter((t) => parked.has(t.id) && !occupied(t.id)).length;
    // When nothing here can move and what is blocked waits on another repo,
    // no land here advances it: that repo's own land closes the blocker, and
    // the round after reads it closed. A slice that waits for the lock can move:
    // it goes on when the lock frees.
    const elsewhere = [
      ...new Set(
        blocked.flatMap((t) => t.foreignBlockers.filter((b) => !isTicketId(b))),
      ),
    ];
    const advance = draining
      ? "draining"
      : elsewhere.length &&
          !running.length &&
          !waitingOnLock.length &&
          !toLand.length &&
          queued <= 0
        ? `waiting on another repo: ${elsewhere.map(ref).join(", ")}`
        : "land one to advance";
    const roundLine = `${running.length} running · ${
      quiet.length ? `${quiet.length} quiet · ` : ""
    }${
      waitingOnLock.length
        ? `${waitingOnLock.length} waiting for the lock · `
        : ""
    }${waitingOnYou.length ? `${waitingOnYou.length} waiting for you · ` : ""}${
      toLand.length ? `${toLand.length} to land · ` : ""
    }${queued > 0 ? `${queued} queued · ` : ""}${blocked.length} blocked · ${
      onHuman.length ? `${onHuman.length} waiting on a human · ` : ""
    }${pausedNow.length ? `${pausedNow.length} paused · ` : ""}${
      checkSaidNo ? `${checkSaidNo} waiting on startCheck · ` : ""
    }${checkFails ? `${checkFails} startCheck failing · ` : ""}${
      openNow.length
    } open${parked.size ? ` · ${parked.size} parked` : ""}${
      held ? ` · ${held} held` : ""
    } — ${advance}`;
    if (
      roundLine !== lastRoundLine ||
      Date.now() - lastRoundLineAt >= heartbeatMs
    ) {
      console.log(`[round ${round}] ${roundLine}`);
      lastRoundLine = roundLine;
      lastRoundLineAt = Date.now();
    }

    /**
     * The sessions that are open and can get somewhere. One that waits for the DB
     * lock cannot, when what holds the lock does not go on either. `goingOn` reads
     * the tracker for a slice parked on its review, so the cheap question first.
     */
    const working = (): boolean =>
      up.some((t) => !onLock.has(t.id)) ||
      (up.length > 0 && goingOn(tickets).some((t) => up.includes(t)));

    /**
     * No start works, whatever the ticket, and the run has tried for long enough. It
     * waits for the sessions that are open, because it is what lands them. It starts
     * nothing more, and ends when they are done.
     */
    if (startsGivenUp() && !once) {
      // By the one whose time is over: the other may have begun just now.
      const comesUp = !noneCameUpInTime();
      const since = comesUp
        ? `every agent has crashed since ${clock(
            crashingSince,
          )}, whatever the ticket`
        : `no session has come up since ${clock(
            failingStartsSince,
          )}, whatever the ticket`;
      const going = goingOn(tickets);
      // Not the last try, which has its window yet.
      const left = going
        .filter((t) => !launchedAt.has(t.id) || hasSession(t.id))
        .map((t) => ref(t.id));
      if (left.length > 0 && !saidGivenUp) {
        saidGivenUp = true;
        console.log(
          `\n[round ${round}] ${since} — trying no more. The run ends when ${left.join(
            ", ",
          )} ${left.length === 1 ? "is" : "are"} done.`,
        );
      }
      if (going.length === 0 && remaining.every((t) => t.open)) {
        console.log(
          `\n  nothing can advance — ${since}. ${
            comesUp
              ? `How the last ones ended:${crashedLines()}\n  Look at the memory of this machine and at the agent's service`
              : `How the last starts failed:${failedStartLines()}\n  Look at what ${
                  launcher.name
                } opens`
          }, or start one by hand, which shows the error: ${byHand(
            [
              ...(comesUp ? crashedInARow : failedInARow).keys(),
            ].pop() as TicketId,
          )}\n  Then pick the run up again:\n\n    ${resumeCommand()}`,
        );
        process.exitCode = 1;
        break;
      }
    }

    /**
     * Nothing running, nothing startable, and nothing left that can go on: every
     * further round is a sleep that prints the same line. Stop and say what is
     * holding it, rather than looking busy.
     *
     * Everything left is then parked with nothing due, waits on a person, is paused
     * or refused by `startCheck`, or waits for one of those, however deep. For a while
     * the last did not count for a parked one, and one blocked ticket kept a run
     * going until the morning that had nothing left to do.
     *
     * Not while a parked slice is already due a retry (`goingOn`). Its triggers are
     * outside events, except one: this round's own land moved the base branch, and a
     * `gates` park waiting on exactly that must get its next round. Any land gets one,
     * since under --parent a child may have joined meanwhile.
     *
     * Nor while someone has a rebase or merge in progress in a slice's worktree:
     * finishing it moves the branch, which retries the land, so this run still has
     * something coming.
     *
     * A drain has its own ending below, for the same tickets and those it left.
     */
    if (
      !draining &&
      nothingToStart &&
      toLand.length === 0 &&
      remaining.every((t) => t.open) &&
      !up.some((t) => !onLock.has(t.id)) &&
      goingOn(tickets).length === 0
    ) {
      const waitsOnKeptBack = waitingOnKeptBack(tickets);
      const isKeptBack = (t: Ticket) => paused.has(t.id) || refused.has(t.id);
      // Left over once those are named: what waits for a parked one, by its edge, the
      // DB lock or the slot of its group.
      const behind = remaining.filter(
        (t) =>
          !parked.has(t.id) && !waiting.has(t.id) && !waitsOnKeptBack.has(t.id),
      );
      if (remaining.every((t) => parked.has(t.id))) {
        console.log("\n  nothing can advance — every open slice is parked.");
        break;
      }

      /**
       * When what holds the rest is a person: it does not wait for them, who may be
       * days. It names the tickets to close and the command that picks the run up after.
       */
      if (openNow.some((t) => waiting.has(t.id) && !parked.has(t.id))) {
        const gates = new Map<
          TicketId,
          { outside: boolean; blocks: TicketId[] }
        >();
        for (const t of openNow) {
          if (t.human) gates.set(t.id, { outside: false, blocks: [] });
        }
        for (const t of openNow) {
          for (const b of t.blockedBy) gates.get(b)?.blocks.push(t.id);
          for (const b of t.foreignHuman) {
            const g = gates.get(b) ?? { outside: true, blocks: [] };
            g.blocks.push(t.id);
            gates.set(b, g);
          }
        }
        console.log("\n  nothing can advance — what is left waits on a human:");
        for (const [id, g] of gates) {
          console.log(
            `    ${ref(id)}  ${config.humanLabel}${
              g.outside
                ? isTicketId(id)
                  ? ", outside this set"
                  : ", in another repo"
                : ""
            }${
              g.blocks.length ? ` — blocks ${g.blocks.map(ref).join(", ")}` : ""
            }`,
          );
        }
        console.log(
          `  Close ${
            gates.size === 1 ? "it" : "them"
          } when done, then pick the run up again:\n\n    ${resumeCommand()}`,
        );
        process.exitCode = 1;
        break;
      }

      /**
       * When it is a label someone took off. It may never come back, so the run does
       * not wait for it; the list after the loop names the paused tickets and the
       * command that starts them. So for a ticket `startCheck` refuses: what it wants
       * may take a person until morning. One it fails for is waited for first, for
       * `startCheckOutageMs`.
       */
      if (pausedNow.length + refusedNow.length > 0) {
        const [left, onOne] =
          refusedNow.length === 0
            ? ["is paused", "waits on one that is"]
            : pausedNow.length === 0
              ? ["waits on startCheck", "is blocked by one that does"]
              : [
                  "is paused or waits on startCheck",
                  "is blocked by one that is or does",
                ];
        console.log(
          `\n  nothing can advance — every ticket left ${left}${
            remaining.some((t) => waitsOnKeptBack.has(t.id) && !isKeptBack(t))
              ? `, or ${onOne}`
              : ""
          }${remaining.some((t) => parked.has(t.id)) ? ", or is parked" : ""}${
            behind.length ? ", or waits for one that is" : ""
          }.`,
        );
        process.exitCode = 1;
        break;
      }

      const forParked = new Set(
        remaining
          .filter((t) => parked.has(t.id))
          .flatMap((t) => Object.values(waitingBehind(t, tickets)).flat()),
      );
      const others = behind.filter((t) => !forParked.has(t));
      if (others.length === 0) {
        console.log(
          "\n  nothing can advance — every ticket left is parked, or waits for one that is.",
        );
        break;
      }

      // Tickets that wait for the DB lock and hold it themselves, or for each other.
      console.log(
        "\n  nothing can advance — what is left waits for something that does not come in this run:",
      );
      for (const t of others) {
        const why = [
          ...blockersInRun(t, tickets).map((b) => `waits for ${ref(b.id)}`),
          ...whyHeldBack(t, tickets),
        ];
        console.log(`    ${ref(t.id)}  ${why.join(", and ")}`);
      }
      if (holder) {
        console.log(
          `  DB lock held by:\n    ${holder.replaceAll("\n", "\n    ")}`,
        );
      }
      // The parked list has the command too.
      if (parked.size === 0) {
        console.log(`  To pick the run up again:\n\n    ${resumeCommand()}`);
      }
      process.exitCode = 1;
      break;
    }

    /**
     * The same stop, when the disk is what holds the rest: nothing running,
     * nothing left to land, and a slice that could start is held below
     * minFreeDiskGb. Only a land frees space inside a run, and none is coming.
     * Exits 1 even with nothing parked, because the work is not done.
     */
    if (
      heldOnDisk.length > 0 &&
      !startsFail() &&
      !working() &&
      prepped.length === 0 &&
      remaining.every((t) => {
        if (handsOff(t.id)) return false;
        const p = parked.get(t.id);
        if (p) return retryDue(t.id, p) === null;
        return !(
          hasWorktree(t.id) &&
          (isReadyToLand(t.id) || (autoLand && autoFinished(t.id)))
        );
      })
    ) {
      const left = freeGbFor((heldOnDisk[0] as Ticket).id);
      console.log(
        `\n  nothing can advance — nothing is running or left to land, and ${heldOnDisk
          .map((t) => ref(t.id))
          .join(", ")} cannot start: ${
          left === null
            ? "the disk is"
            : `${gb(left)} free where the worktrees go,`
        } below minFreeDiskGb (${minFreeDiskGb}). Nothing in this run will free space; free some, or lower minFreeDiskGb in slice.config.ts, and run again:\n\n    ${resumeCommand()}`,
      );
      process.exitCode = 1;
      break;
    }

    /**
     * The same stop, when a lockfile on the base holds the rest. A person repairs
     * the base, and nothing in this run brings that any nearer. A slice that has a
     * worktree and is still to be started again is waited for.
     */
    if (
      baseStale &&
      !startsFail() &&
      !working() &&
      prepped.length === 0 &&
      remaining.every((t) => {
        if (handsOff(t.id) || nextRoundSays(t.id)) return false;
        const p = parked.get(t.id);
        if (p) return retryDue(t.id, p) === null;
        if (!hasWorktree(t.id)) return true;
        return !awaitingLand(t, () => false) && !tried.has(t.id);
      })
    ) {
      const cannot = runnable(tickets, holder !== "").filter(isNew);
      if (cannot.length > 0 && baseHoldsStarts()) {
        const { lockfile } = baseStale;
        console.log(
          `\n  nothing can advance — nothing is running or left to land, and ${cannot
            .map((t) => ref(t.id))
            .join(
              ", ",
            )} cannot start: ${lockfile} does not match package.json on ${baseBranch}. Repair it first: ${repairBase(
            lockfile,
          )}. Then run again:\n\n    ${resumeCommand()}`,
        );
        process.exitCode = 1;
        break;
      }
    }

    /**
     * What `azelf drain` asked for: nothing that has started can go on. Not when
     * the last of it was the last of the plan: the next round then says that every
     * ticket is closed, and the run ends as any other. Looked for once more
     * first, so a drain taken back during this round does not end the run. Under
     * --parent the children are read once more, for the list of what is left.
     */
    if (draining) noteDrain(tickets);
    if (draining && parentId !== undefined && goingOn(tickets).length === 0) {
      joinChildren(parentId);
    }
    if (
      draining &&
      tickets.some((t) => t.open) &&
      goingOn(tickets).length === 0
    ) {
      // Neither parked, which has its list below, nor without a worktree.
      const waits = tickets.filter(
        (t) => t.open && hasWorktree(t.id) && !parked.has(t.id),
      );
      console.log(
        `\n  drained — nothing that has started can go on.${
          waits.length
            ? ` ${waits.map((t) => ref(t.id)).join(", ")} ${
                waits.length === 1
                  ? "has a worktree, but waits"
                  : "have worktrees, but wait"
              } for something that does not come in this run.`
            : ""
        }`,
      );
      drained = true;
      process.exitCode = 1;
      break;
    }

    const waitFrom = Date.now();
    const pause = finishedSince().length > 0 ? 0 : intervalMs;
    await new Promise<void>((r) => {
      if (stoppedBy) return r();
      const timer = setTimeout(r, pause);
      wakeFromSleep = () => {
        clearTimeout(timer);
        r();
      };
    });
    wakeFromSleep = null;
    noteSleep(waitFrom, Date.now(), pause);
  }
} catch (e) {
  stopOnError(errorLine(e));
  // Not a network blip, which never reaches here: a bug, and its stack is
  // what finds it.
  console.error(e);
}

await waitForLandedCi();

// A landed ticket the tracker has not been read as closed. Read once more
// first, so a run that ends the round of its last land does not list a close
// that went through, and a close that failed gets one more try.
retryCloses();
if (closePending.size > 0) {
  console.log(
    `\n── landed, not seen closed on ${tracker.name} (${closePending.size}) ─────────`,
  );
  for (const id of closePending.keys()) {
    console.log(
      `  ${ref(
        id,
      )}  close it by hand if it is still open: its dependents' sessions refuse to start while it is`,
    );
  }
  process.exitCode ||= 1;
}

// Landed, but only because a gate was re-run. Before the parked list, which
// is the part that needs doing; this is the part that needs knowing.
if (landedOnRetry.size > 0) {
  console.log(
    `\n── landed on a retried gate (${landedOnRetry.size}) ─────────────────`,
  );
  for (const [id, flaky] of landedOnRetry) {
    for (const f of flaky) {
      console.log(`  ${ref(id)}  \`${f.gate}\` passed on retry ${f.retry}`);
    }
  }
  console.log(
    "\n  Each failed first and passed on a re-run. Find the flaky test before it",
  );
  console.log("  hides a real failure the same way.");
}

/**
 * The command that picks this run up where it stopped: its own flags, minus
 * `--once`, and the tickets it left open, which are the parked ones when
 * parking is what stopped it. Ids rather than none: a run of every ready
 * ticket would plan again from the tracker, and that can be a different set.
 * Under --parent, none: the parent IS the set, read again on resume, and ids
 * beside it would only be refused. Not the paused ones: a ticket that is named
 * runs without the label, so the resume would start what someone held back.
 * The list of them at the end has its own command.
 *
 * It reads what `azelf first` asked for before it answers. A stop prints this in
 * the middle of a round, after a land that can take half an hour, and the command
 * is what someone goes on with: it has to have the order they were promised.
 */
function resumeCommand(): string {
  noteFirst(tickets);
  return runCommand(openIds());
}

/** `resumeCommand` with --no-ci: for slices parked because CI did not start. */
function noCiCommand(): string {
  return runCommand(openIds(), noCi ? [] : ["--no-ci"]);
}

/** The run's open tickets, as a resume names them: none under --parent. */
function openIds(): TicketId[] {
  return parentId === undefined
    ? tickets.filter((t) => t.open && !paused.has(t.id)).map((t) => t.id)
    : [];
}

/**
 * This run's own command, minus `--once`, over `ids` instead of its own, with
 * `more` flags after its own.
 */
function runCommand(ids: TicketId[], more: string[] = []): string {
  // Named ids replace --parent: the two together are refused.
  const dropParent = (a: string, i: number) =>
    ids.length > 0 && (a === "--parent" || argv[i - 1] === "--parent");
  const flags = argv.filter(
    (a, i) =>
      a !== "--once" &&
      !dropParent(a, i) &&
      !(isTicketId(a) && !VALUE_FLAGS.has(argv[i - 1] ?? "")),
  );
  return [launcherCommand(), "run", ...flags, ...more, ...ids].join(" ");
}

/**
 * How to call azelf from the main checkout: the launcher `azelf init` wrote,
 * else this package's CLI through bun. Never `bunx azelf`: in a repo without
 * `node_modules/.bin/azelf` that asks the registry, where the name belongs to
 * a stranger's package, and consumer-b downloaded it (scripts/slice-files.ts).
 */
function launcherCommand(): string {
  return existsSync(join(repoRoot, "scripts", "azelf"))
    ? "./scripts/azelf"
    : `bun ${join(ownRoot, "bin", "azelf.ts")}`;
}

// One that came while the last round ended: the commands below name the tickets
// in the order of the list. A stop may have printed its command before this one
// came, in the old order, so it is printed again.
// Not under --parent, where it names no tickets and so has no order.
const movedLate =
  noteFirst(tickets) && parentId === undefined && openIds().length > 0;

// Before the parked list, whose command starts these too. The paused ones have a
// list of their own, because the resume command leaves them out.
const notStarted = drained
  ? tickets.filter(
      (t) =>
        t.open &&
        !hasWorktree(t.id) &&
        !parked.has(t.id) &&
        !paused.has(t.id) &&
        !refused.has(t.id),
    )
  : [];
if (notStarted.length > 0) {
  console.log(
    `\n── not started (${
      notStarted.length
    }) ────────────────────────\n  ${notStarted
      .map((t) => ref(t.id))
      .join(" ")}`,
  );
}

// Whatever ended the run, and before the resume command too: it names these, and
// the next run asks about them again.
const refusedAtEnd = tickets.filter((t) => t.open && refused.has(t.id));
if (refusedAtEnd.length > 0) {
  console.log(
    `\n── waiting on startCheck (${refusedAtEnd.length}) ─────────────────────`,
  );
  for (const t of refusedAtEnd) {
    const blocks = tickets
      .filter((o) => o.open && o.blockedBy.includes(t.id))
      .map((o) => ref(o.id));
    const since = failingSince.get(t.id);
    console.log(
      `  ${ref(t.id)}  ${refusalLine(refused.get(t.id) as StartRefusal)}${
        since === undefined ? "" : `, and has failed since ${clock(since)}`
      }${blocks.length ? ` — blocks ${blocks.join(", ")}` : ""}`,
    );
  }
}

/**
 * The last word of a run: what did not land, and what to do about each.
 *
 * Printed after the loop for every exit path, because "the run ended" and "the
 * work is done" are different things and the difference must not be something
 * you infer from scrollback.
 */
if (parked.size > 0) {
  console.log(`\n── parked (${parked.size}) ─────────────────────────────`);
  for (const [id, p] of parked) {
    console.log(`  ${ref(id)}  ${p.reason}`);
    if (hasWorktree(id)) console.log(`     ${worktreeFor(id)}`);
    const t = tickets.find((o) => o.id === id);
    for (const line of t ? heldUpBy(t, tickets) : []) {
      console.log(`     ${line}`);
    }
  }
  // Nothing in these was judged, so there is nothing to fix in them: what
  // has to change is GitHub's side, which their lines above name.
  const waitingForCi = [...parked]
    .filter(([, p]) => p.kind === "ci")
    .map(([id]) => ref(id));
  if (waitingForCi.length) {
    console.log(
      `\n  ${waitingForCi.join(", ")} ${
        waitingForCi.length === 1 ? "waits" : "wait"
      } for CI, not for a fix: CI did not start, so nothing in ${
        waitingForCi.length === 1 ? "it" : "them"
      } was judged. Once CI runs again, the last command below tries ${
        waitingForCi.length === 1 ? "it" : "them"
      } again. To land without CI instead:\n\n    ${noCiCommand()}`,
    );
  }
  // Not the park line's "retried when …": that is a running dispatcher's
  // promise, and this one is exiting.
  console.log(
    "\n  Nothing retries them now that this run has stopped. The next run starts",
  );
  console.log(
    "  with nothing parked and tries each again: fix what the reason names first",
  );
  console.log("  (commit in the worktree, or correct the ticket).");
  const toLand = [...parked.values()].filter(
    (p) => !startsAgain(p.kind),
  ).length;
  if (toLand > 0) {
    console.log(
      `  To land one without the review: ./scripts/slice-land.sh <ticket>${
        toLand > 1 ? "  (one at a time)" : ""
      }`,
    );
  }
  console.log(`  To pick the run up again:\n\n    ${resumeCommand()}`);
  process.exitCode = 1;
} else if (
  (stoppedOnError ||
    stoppedBy ||
    drained ||
    movedLate ||
    refusedAtEnd.length > 0) &&
  // With only paused tickets left there are no ids to name, and a run without
  // ids is a run of every ready ticket.
  (parentId !== undefined || openIds().length > 0 || paused.size === 0)
) {
  console.log(`\n  To pick the run up again:\n\n    ${resumeCommand()}`);
}

// Whatever ended the run: a paused ticket was not started, and the resume
// command above leaves it out.
const pausedAtEnd = tickets.filter((t) => t.open && paused.has(t.id));
if (pausedAtEnd.length > 0) {
  console.log(
    `\n── paused (${pausedAtEnd.length}) ─────────────────────────────`,
  );
  for (const t of pausedAtEnd) {
    const blocks = tickets
      .filter((o) => o.open && o.blockedBy.includes(t.id))
      .map((o) => ref(o.id));
    console.log(
      `  ${ref(t.id)}  no longer labelled ${config.readyLabel}, not started${
        blocks.length ? ` — blocks ${blocks.join(", ")}` : ""
      }`,
    );
  }
  const left = tickets.filter((t) => t.open);
  const it = pausedAtEnd.length === 1 ? "it" : "them";
  console.log(
    `\n  To start ${it}${
      left.length > pausedAtEnd.length ? " with the rest of this run" : ""
    }, with the label or without it:\n\n    ${runCommand(
      left.map((t) => t.id),
    )}`,
  );
}

// Landed, with nothing in CI having judged them: the file says what clears
// them, and this run is the last place anyone is told.
if (landedWithoutCi.length > 0) {
  console.log(
    `\n  landed without CI: ${landedWithoutCi
      .map((id) => ref(id))
      .join(", ")} — see .slice-reviews/${WITHOUT_CI}`,
  );
}

// After the parked list, because a hold is not something to fix: it is
// someone's, and the line is who and how to give it back. A hold has no
// process behind it and never expires, so a forgotten one is found here. Read
// again, because one taken during the last round's land has not been seen.
readHolds(tickets);
const heldAtEnd = tickets.filter((t) => t.open && holds.has(t.id));
if (heldAtEnd.length > 0) {
  console.log(
    `\n── held (${heldAtEnd.length}) ───────────────────────────────`,
  );
  for (const t of heldAtEnd) {
    const h = holds.get(t.id) as Hold;
    const wt = worktreeFor(t.id);
    console.log(`  ${ref(t.id)}  ${describeHold(h)}`);
    console.log(`     release: ${releaseCommand(t.id, wt, h)}`);
  }
  console.log(
    "\n  Nothing lands, relaunches or removes them until they are released.",
  );
}

// A session whose turn is over and whose slice nobody has released: the run
// is exiting, and this is where a person looks last. Said with what releases
// it, and with the one thing the run can no longer promise.
const waitingAtEnd = tickets.filter(
  (t) => t.open && waitingForYou(t.id) !== null,
);
if (waitingAtEnd.length > 0) {
  console.log(
    `\n── waiting for you (${waitingAtEnd.length}) ─────────────────────`,
  );
  for (const t of waitingAtEnd) {
    const said = waitingForYou(t.id) as Finished;
    const wt = worktreeFor(t.id);
    console.log(
      `  ${ref(t.id)}  ${
        said.kind === "stuck"
          ? `stuck: ${firstLine(said.report)}`
          : `finished at ${said.head.slice(0, 7)}`
      }`,
    );
    console.log(`     report: ${wt}/${FINISHED_MARKER}`);
    if (said.kind === "finished") {
      console.log(`     ./scripts/slice-done.sh in ${wt} lands it`);
    }
  }
  console.log(
    "\n  Their sessions are still open in their tabs; this run no longer watches them.",
  );
}

// Open, and with nothing to do until the lock frees. Not the ones listed above.
const onLockAtEnd = tickets.filter(
  (t) => t.open && lockIdle.has(t.id) && !waitingAtEnd.includes(t),
);
if (onLockAtEnd.length > 0) {
  console.log(
    `\n  still open in their tabs, waiting for the DB lock: ${onLockAtEnd
      .map((t) => ref(t.id))
      .join(", ")} — the next run goes on with them`,
  );
}

// Live sessions that had shown no sign of work for a while when the run
// ended: whatever they are, nobody is watching them now.
const quietAtEnd = tickets.filter(
  (t) => t.open && quietSince.has(t.id) && !holds.has(t.id) && hasSession(t.id),
);
if (quietAtEnd.length > 0) {
  console.log(
    `\n── quiet (${quietAtEnd.length}) ──────────────────────────────`,
  );
  for (const t of quietAtEnd) {
    console.log(
      `  ${ref(t.id)}  no sign of work since ${clock(
        quietSince.get(t.id) as number,
      )}`,
    );
    console.log(`     ${worktreeFor(t.id)}`);
  }
  console.log(
    "\n  Look at their tabs: one that stopped on an error goes on when it is told to.",
  );
}

// The very last line, because it is the one an unwatched run is read by. Exit
// 2 only over a run that would otherwise say 0: 1 keeps meaning "work is
// left", and 2 means everything landed and the last review has something to
// read.
if (planReview) {
  const { findings, path } = planReview;
  if (findings === 0) {
    console.log("\n  plan review: no cross-cutting findings.");
  } else {
    console.log(
      findings === null
        ? `\n  plan review: no result — it did not return, or gave no count → ${path}`
        : `\n  plan review: ${findings} finding${
            findings === 1 ? "" : "s"
          }, all of it already landed → ${path}`,
    );
    if (!process.exitCode) process.exitCode = 2;
  }
}

// Last, over whatever the ending set: a run that was stopped exits as the
// shell says a stopped process does, so a wrapper can tell it from one that
// finished with work left (1) or with a review to read (2).
if (stoppedBy) process.exitCode = stoppedBy === "SIGINT" ? 130 : 143;
