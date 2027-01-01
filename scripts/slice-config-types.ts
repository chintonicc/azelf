/**
 * What a `slice.config.ts` may say: the types, and nothing that runs.
 *
 * Apart from the loader in slice-config.ts because a consumer's `tsc` checks
 * every file its config's imports reach. The package ships its source, so
 * `skipLibCheck` does not help, and an `export type` is erased only at run time.
 * The loader uses `Bun`, and a consumer without `@types/bun` got eight errors
 * from it for importing `SliceConfig` (consumer-a). So nothing here, and nothing
 * else index.ts reaches, may import the loader, name `Bun` or use
 * `import.meta.main`, which `@types/node` 20 does not know;
 * tests/scripts/consumerTypes.test.ts checks it.
 */

import type { Agent, Effort } from "./slice-agent";
import type { Gate } from "./slice-gates";
import type { Launcher } from "./slice-launcher";
import type { Tracker } from "./slice-tracker";

export type SliceConfig = {
  /** Branch slices are cut from and land onto. */
  baseBranch: string;
  /** Branch name template. Must contain `{n}` and must round-trip. */
  branchPattern: string;
  /** Worktree location, relative to the repo root. `{repo}` and `{n}`. */
  worktreeDir: string;
  /**
   * Issue label marking a ticket as runnable. Taking it off a ticket that has
   * not started pauses the ticket in a run that is going.
   */
  readyLabel: string;
  /** Paths only one worktree may hold changes to at a time. `[]` disables. */
  exclusiveLockPaths: string[];
  /**
   * The tracker label on tickets that will touch `exclusiveLockPaths`.
   * Optional; unset means no ticket is known to need the lock ahead of time.
   *
   * The DB lock makes two migration-bearing slices safe: one claims it, and
   * the other is refused at `db-lock.sh claim` and exits, to be relaunched
   * once it frees. That still opens a session only for it to stop again. A
   * labelled ticket is scheduled as a group of one instead: while any
   * labelled ticket is in flight (it has a worktree and is not landed), no
   * other labelled ticket starts. Setting it with no `exclusiveLockPaths` is
   * an error, since a label with nothing to protect is a typo.
   */
  exclusiveLockLabel?: string;
  /**
   * The tracker label on tickets only a person can do: a check on a device,
   * a decision, a sign-off. Optional; unset, every ticket is agent work.
   *
   * Such a ticket is never dispatched, even when named on the command line.
   * It stays in the plan as "waiting on a human" and holds its dependents
   * until someone closes it. A run whose remaining work all waits on one
   * stops and prints the command that picks it up again.
   */
  humanLabel?: string;
  /**
   * A command that says whether a ticket may start, asked in the main checkout
   * before the ticket gets its worktree. Optional; left out or `[]`, nothing is
   * asked. It gets SLICE_TICKET, and on stdin the text the session would get as
   * `.slice-ticket.md`.
   *
   *   startCheck: ["./scripts/may-start.sh"]
   *
   * - Exit 0: the ticket may start.
   * - Exit 1: it waits, and what the command printed is the reason. A waiting
   *   ticket takes no slot and is asked again each round, so it starts by itself
   *   once the reason is gone.
   * - Anything else, a command that cannot be started, or no answer within a
   *   minute: it waits too, and the run says that the check itself failed. With
   *   nothing else to do, the run asks again for 30 minutes before it ends.
   *
   * Several tickets can be asked at the same time, so the command should only
   * read. For a condition azelf cannot know: on consumer-b a ticket that touches
   * another person's files needs a line in an approvals file first, a gate
   * checked that at the end, and one was built halfway before anyone saw it.
   */
  startCheck?: string[];
  /** Gitignored files copied into each new worktree. */
  provisionCopy: string[];
  /**
   * The command that installs a worktree's dependencies: after a prep, and
   * again after a rebase that brought a new manifest or lockfile from the base.
   * Optional; left out, the lockfile in the checkout decides (bun.lock or
   * bun.lockb → `bun install --frozen-lockfile`, pnpm-lock.yaml → `pnpm install --frozen-lockfile`, yarn.lock →
   * `yarn install --frozen-lockfile`, package-lock.json → `npm ci`, no
   * package.json → nothing). None of them changes the lockfile, with one
   * exception: a prep over a worktree whose slice changed a package.json and not
   * bun's lockfile yet runs the plain `bun install`, which updates it. At the land
   * such a slice is stopped. A command
   * set here is used as given, without either. `[]` installs nothing, said on purpose — a Python
   * repo whose virtualenv is per machine, say. See scripts/slice-install.ts
   * for the two repos that made `bun install` the wrong default.
   */
  install?: string[];
  /**
   * Minutes the install step may take, at the prep, after a rebase and in
   * `azelf on-base`, before it is stopped together with the processes it started. Optional; 10 when
   * left out, `0` sets no limit. Time the Mac slept does not count.
   *
   * On consumer-a `bun install` sat for 30 minutes on a stalled registry
   * connection. The prep runs inside the dispatcher's round, so the whole run
   * stood still and said nothing; the next install took 3 seconds. At the prep
   * a timeout is said and the install tried once more, with the same limit; a
   * second one fails the prep. After a rebase one timeout parks the slice, as a
   * failed install does, and `azelf on-base` ends there. An install that fails by itself is never tried again.
   *
   * Set it above your slowest honest install, a cold cache included. With a
   * limit the install has no terminal to ask on (an ssh passphrase, say).
   */
  installTimeoutMinutes?: number;
  /**
   * A command run after every land, in the main checkout, as the last step of
   * slice-land.sh: after the push, the close and the cleanup, and while the
   * land lock is still held, so the next land waits for it. It gets
   * SLICE_TICKET and SLICE_LANDED_HEAD. Optional; left out or `[]`, nothing
   * runs.
   *
   * For a check that only a landed base can answer: consumer-b deploys from
   * main, and under --auto nobody looked at the deploy before the next slice
   * landed on top of it. A failure leaves the land as it is — it is pushed and
   * closed — and stops the dispatcher. azelf sets no timeout: a check that can
   * hang bounds itself (`curl --max-time`).
   */
  afterLand?: string[];
  /**
   * GitHub Actions workflows whose run on the landed SHA the dispatcher reads
   * after each land, by the name GitHub shows for them. The push to the base
   * branch starts them anyway; this reads their verdict, once a round, and
   * does not hold the next land for it. Optional; left out, nothing is read.
   *
   *   afterLandCi: { workflows: ["Tests", "Docker-Gate"] }
   *
   * - A red run stops the landing, like a failed `afterLand`: the land stays
   *   landed and closed, and the same command picks the run up once the base
   *   is fixed. A land that fell inside the red run's minutes is on top of it.
   * - A run that never started (an account out of minutes) stops nothing. It
   *   is said with GitHub's words and noted in landed-without-ci.md.
   * - A run cancelled by a newer push to the base is judged by that push's run
   *   when this run landed it, and left to the next run on the base when
   *   someone else did. Cancelled with nothing after it, it is noted.
   * - None after `deadlineMinutes` (default 30): noted, as not checked.
   * - The run's last land is waited for, up to the same deadline.
   * - `azelf run --no-ci` reads nothing, and notes every land.
   *
   * Leave out a workflow that is red on the base for reasons of its own: it
   * would stop every run. Needs `gh`, signed in, and an origin on GitHub.
   */
  afterLandCi?: { workflows: string[]; deadlineMinutes?: number };
  /**
   * Commands the conflict resolver may run, as prefixes: the repo's test
   * command, a compile check. Optional; without it the resolver edits and
   * runs nothing, and only the gates afterwards say whether the resolution
   * holds. Each prefix allows every command that starts with it.
   *
   *   resolverCommands: [".venv/bin/python -m pytest", "npm run test:alle"]
   *
   * On consumer-b the resolver's transcript read "every Python call in this
   * session was refused": a headless run can run nothing it was not allowed,
   * and the prompt asked it to check its work. Keep the list to what a
   * resolution needs to prove itself; the resolver is an unwatched run.
   */
  resolverCommands?: string[];
  /**
   * Directories the spec reviewer may read besides the worktree, relative to
   * the repo root or absolute. Optional. For a ticket whose facts live
   * elsewhere: the other repo's clone, a folder of specs outside the
   * checkout. On consumer-b the reviewer marked every such fact `UNVERIFIED:`
   * and a person compared field names by hand. Each must exist: the point is
   * a path you know.
   *
   *   reviewReadDirs: ["../api", "../design/specs"]
   */
  reviewReadDirs?: string[];
  /**
   * Steps to run in a slice's worktree after a rebase, when the base brought a
   * change to a file that matches `when`. Optional; nothing runs without it.
   * `when` takes the overlap report's patterns (`*`, `**`, a trailing `/`),
   * `run` is an argv, `name` is for the log (the command when left out).
   *
   *   refresh: [
   *     { when: ["requirements*.txt"], run: [".venv/bin/pip", "install", "-r", "requirements-dev.txt"] },
   *     { when: ["scripts/inventory.json"], run: ["node", "scripts/inventory.mjs", "--write"], name: "inventory" },
   *   ]
   *
   * Two things on consumer-b wanted this: a venv shared by the install step,
   * pinned by requirements.txt, which main raised, so every slice's suite was
   * red for a reason none of them caused; and a generated file with a count
   * in it, merged by hand at a conflict and wrong by one. Tracked changes a
   * step leaves are committed on the branch as one commit, so a regenerated
   * file lands; a venv install leaves none. After a rebase of its own a
   * session runs the same steps with `slice-refresh.sh`, and commits what they
   * change itself. A step that fails parks the slice, as a red gate would.
   * Lockfiles need no entry: `install` already runs again when the base moved
   * one.
   */
  refresh?: { when: string[]; run: string[]; name?: string }[];
  /**
   * Free space, in GB, the dispatcher keeps where the worktrees go. Optional;
   * 10 when left out. Below it, nothing new is prepped: landing carries on,
   * and each land removes a worktree.
   *
   * A worktree is a checkout plus its own `node_modules`, about 3 GB on
   * consumer-a. A prep that ran out of space partway left 2.4 GB behind and
   * was retried every round, so the floor is checked before a prep, not
   * learned from one failing. Set it to what two of your worktrees and a gate
   * run need. `0` turns the check off.
   */
  minFreeDiskGb?: number;
  /**
   * How many lands may run their gates at once on this machine, counted over
   * all runs in all repos. Optional; 2 when left out, `0` sets no limit.
   *
   * Lands in one repo wait for each other anyway; runs in different repos knew
   * nothing of each other. Three full suites at once, beside four sessions,
   * brought a Mac with 10 cores to a load of 137: a suite that takes 4 minutes
   * alone took 36, and tests failed that pass alone. Measured on an idle one,
   * two suites at once are done sooner than one after the other, and a third
   * brings next to nothing and makes each take more than twice as long.
   *
   * A land over the number is put off, not waited for: the run starts
   * sessions and does the rest of its round, and tries again in the next.
   * The gates a session runs itself (`slice-gates.sh`) neither count nor wait,
   * and neither do a land's wait for CI, its reviews and its resolver. Each run
   * goes by the number in its own config. Lower it to 1 for a suite that takes
   * the whole machine.
   */
  landGatesAtOnce?: number;
  /**
   * Keep the Mac awake while a run lasts. Optional; on when left out, and
   * nothing anywhere but macOS. `false` turns it off.
   *
   * The run starts `caffeinate -is -w <its pid>`, which ends with it. On
   * consumer-b the Mac slept under a run twice in one evening: the session's
   * API call died with "Your computer went to sleep mid-response", it sat at
   * its prompt with 30 files uncommitted, and the run said "1 running" for an
   * hour and a half. `-s` holds only on mains power, and a closed lid sleeps
   * regardless. So the run says when it is on battery, at the start and at
   * each change to it, whatever this is set to, and says how long a sleep
   * paused it once it wakes (`noteBattery`, `noteSleep` in slice-run.ts).
   */
  keepAwake?: boolean;
  /**
   * Minutes a running session may go without a sign of work before the run
   * calls it quiet. Optional; 30 when left out, `0` turns it off.
   *
   * A sign of work is a changed file in its worktree, a commit, or a write to
   * its agent transcript when one can be found (Claude Code's, under
   * `~/.claude/projects/`). A quiet session is counted apart from running and
   * said once, with "look at its tab": it may have stopped (the Mac slept, an
   * API error), be waiting at its prompt, or be thinking for a long time.
   * azelf types nothing into it. When its transcript ends on an API error the
   * line names it. Under --auto a session cut off by a lost connection is
   * started again after five minutes, whatever this is set to
   * (`restartCutOff` in slice-run.ts).
   *
   * A held slice is never quiet. One still held this long after the run said
   * so is said once more, with who, why and what releases it.
   */
  quietAfterMinutes?: number;
  /**
   * A block of TCP ports for each slice. Optional; without it no slice is
   * given ports. `size` is 10 when left out.
   *
   * The prep gives a slice the lowest block from `from` on that no other
   * worktree of this repo holds and no process is listening in, keeps it in
   * `.slice-ports` for as long as the worktree lives, and hands it to the
   * session as `SLICE_PORT_BASE` / `SLICE_PORT_COUNT` and in one sentence of
   * its start prompt. What starts a server on it is your repo's business:
   * read `SLICE_PORT_BASE` where a port is chosen.
   *
   * On consumer-b the prompt said "take your own ports", and two parallel
   * sessions took 8846/8847 at once: one tested against the other's server
   * and got a wrong answer with no error, and a `pkill -f` killed the other's
   * mock. Two repos on one machine each want their own `from`.
   *
   *   ports: { from: 20000 }            // 20000–20009, 20010–20019, …
   */
  ports?: { from: number; size?: number };
  /**
   * Paths the overlap report leaves out. Optional; `[]` and omitted are the
   * same. `*` stays inside one path segment, `**` crosses them, a trailing
   * `/` means everything beneath a directory.
   *
   * For paths where two slices touching one file tells you nothing because
   * their edits cannot interact — a lockfile, generated output, a locale
   * catalogue each slice adds its own keys to.
   *
   * NOT for a file every slice APPENDS to. See `ignores()` in
   * scripts/slice-overlap.ts for why that is the exact opposite case, and for
   * the wave that made the distinction concrete.
   */
  overlapIgnore?: string[];
  /**
   * Paths whose leading number is not a sequence, in the syntax of
   * `overlapIgnore`. Optional; `[]` and omitted are the same.
   *
   * A slice that adds `docs/adr/0015-x.md` when the base branch already has
   * another 0015 in that directory — another slice took the same "next"
   * number and landed first — is renumbered at land, or parked without a
   * resolver; see "two files, one number" in scripts/slice-overlap.ts. A
   * directory where two names under one number is normal belongs here.
   */
  numberedIgnore?: string[];
  /**
   * Run the test files a slice adds or changes against the base branch as it
   * was before the slice, and show the spec review the result. Optional; left
   * out, nothing is run.
   *
   * The reviewer has no tools, so "a failing test first" was accepted on the
   * commit message's word. With this set, at land (after the gates, before
   * the review, and only when review is on) the dispatcher makes a throwaway
   * worktree at the commit the slice was rebased onto, checks out the slice's
   * test files into it, and runs `command(files)` there. The exit status and
   * the last lines of output go into the review's prompt. It is evidence for
   * the reviewer and never gates a land by itself: an exit code cannot tell
   * "the fix is missing" from "the checkout is broken".
   *
   * `files` are the patterns for what counts as a test file, in the syntax of
   * `overlapIgnore`. Default: `**\/*.test.*` and `**\/*.spec.*`, at any depth.
   *
   * It costs one extra test run per land. The throwaway worktree gets the
   * slice worktree's `node_modules` as a symlink and the `provisionCopy`
   * files; a slice that changes a manifest or lockfile is skipped, since the
   * base's dependencies are then not the slice's.
   */
  testOnBase?: {
    command: (files: string[]) => string[];
    files?: string[];
  };
  /**
   * What a slice must pass before it lands, in order. Built from the shapes
   * in `slice-gates.ts`; every one must be read-only (see the contract there).
   * TypeScript-only — functions, so the shell bridge cannot carry them and no
   * shell script runs them. `slice-run.ts` is the only consumer.
   */
  gates: Gate[];
  /**
   * Where the tickets and their blocking edges live. Built from a constructor
   * in `slice-tracker.ts` (`github()` ships); see the contract there, in
   * particular what `close` must do. Its `idPattern` decides what a ticket id
   * looks like everywhere — argv, branch names, the round trip, the shell.
   * Functions, so `--sh` carries only its name, pattern and ref template; the
   * shell reaches the methods through `--tracker`.
   */
  tracker: Tracker;
  /**
   * How a prepped worktree becomes an open session. Built from a constructor
   * in `slice-launcher.ts`; `manual()` — print the command, open nothing — is
   * the default when this is absent, and `warp()` and `tmux()` ship. Its
   * `starts` field is what the shell bridge carries (as SLICE_LAUNCHER_STARTS):
   * `slice-session.sh` parks its flags for the autostart hook only when the
   * launcher starts sessions through that hook.
   */
  launcher?: Launcher;
  /**
   * Which coding agent a session runs, and which one reviews a diff before it
   * lands. Built from a constructor in `slice-agent.ts`; `claude()` is the
   * default and `codex()` ships. Only its `sessionCommand` crosses the shell
   * bridge — the review half is headless and belongs to the dispatcher.
   */
  agent?: Agent;
  /**
   * How hard a session works on its ticket: `low`, `medium`, `high`, `xhigh`
   * or `max`. Optional; without it every run of the agent starts as it always
   * did, `effort:` labels mean nothing, and no record is kept.
   *
   *   effort: { default: "high", review: "xhigh" }
   *
   * - A label `effort:<level>` on the ticket wins over `default`. With two, the
   *   higher one counts.
   * - The level is decided when the slice starts, and kept with its worktree.
   *   A session that replaces one gets the same level, and one level more when
   *   a review's BLOCK sent the slice back: up to `xhigh`; `max` stays.
   * - Reviews and the conflict resolver run at `review`, or at `default` when it is
   *   left out, whatever the ticket's level: they catch what a lower one lets
   *   through.
   * - Each slice that lands or is parked is a line in
   *   `.slice-reviews/effort.tsv`, with its levels and what it used
   *   (scripts/slice-effort.ts).
   *
   * The agent says how a level becomes flags (`effort(level)`); `claude()` does.
   * Take an `--effort` out of `sessionFlags`: the two together are refused.
   */
  effort?: { default: Effort; review?: Effort };
  /**
   * A command the agent's own command is run INSIDE, or `[]` — the default.
   *
   * This is what is left of the sandbox. The tooling used to carry a macOS
   * Seatbelt profile for @anthropic-ai/sandbox-runtime: pinned to that tool's
   * 0.0.75 settings schema, ~90 lines of allowRead/allowWrite/allowedDomains
   * tuned to one machine's toolchain layout, and documented in its own comments
   * as breaking interactive input so that the recommended state was already
   * "off". Shipping a default profile that is macOS-only, version-pinned and
   * known-broken is worse than shipping none, so it is gone.
   *
   * What replaces it is the seam and not the policy:
   *
   *   wrapCommand: ["srt", "--settings", ".sandbox.json"]
   *   wrapCommand: ["firejail", "--profile=slice.profile"]
   *   wrapCommand: ["docker", "run", "--rm", "-it", "-v", "$PWD:/w", "img"]
   *
   * The words are prepended to the agent's `sessionCommand`, so the launch
   * becomes `<wrap…> <agent…> "<opening prompt>"`. Supply your own profile;
   * this package has no opinion about what a safe one looks like on your
   * machine, which is precisely the thing the deleted profile got wrong.
   */
  wrapCommand?: string[];
  /**
   * Opening instruction for a slice's session. `{n}` is the ticket.
   *
   * `{parent}` is where the parent spec is mentioned: it becomes a sentence
   * naming `.slice-parent.md` when the worktree has one, and nothing when the
   * ticket hangs under no spec. A prompt without it is told the no-spec case
   * anyway: slice-session.sh appends a sentence saying there is no
   * `.slice-parent.md`, because a prompt written for the usual case ("read
   * the parent spec") sent sessions looking for a file that was not there.
   * A prompt that names `.slice-parent.md` itself instead of using `{parent}`
   * says both things to a ticket without a parent; the run warns about it.
   */
  startPrompt: string;
  /**
   * What `{parent}` becomes when the worktree has a `.slice-parent.md`: your
   * own words, in your own language ("Das Rahmen-Ticket steht in
   * .slice-parent.md — lies es danach …"). `{n}` is the ticket here too.
   * Without a parent spec `{parent}` still becomes nothing, so the prompt
   * never says to read a file that is not there.
   *
   * Left out, it is azelf's sentence: "The spec this ticket hangs under is in
   * .slice-parent.md in this worktree — read the ticket first; where the two
   * disagree, the parent decides." An empty string is refused, because it
   * would drop the parent from the prompt of every ticket that has one. Used
   * only where `startPrompt` has `{parent}`.
   */
  startPromptParent?: string;
  /**
   * What a slice's terminal tab is called, or `false` to leave it alone.
   *
   * Left out, a tab reads `#42 Add export button · #17 home becomes a feed`:
   * the ticket and its title, then the parent (the spec it hangs under, from
   * the `## Parent` section, when it names one) with its title shortened by
   * `shortSpecTitle`. Without this every slice tab reads "Claude Code", and a
   * wave of five is five identical tabs.
   *
   * The ticket comes FIRST because a tab shows about twenty characters and
   * cuts the rest: slices of one spec share a parent, so a parent-first title
   * made them identical again in exactly the place the name was meant to tell
   * them apart. Widen the tab bar to see the spec.
   *
   * slice-session.sh prints it as a terminal title just before the agent
   * starts and sets CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1 for the agent, since
   * Claude Code otherwise retitles the tab with its own running summary. That
   * summary is what you give up here; `false` keeps it.
   *
   *   tabTitle: ({ ref, title }) => `${ref} ${title}`
   *   tabTitle: ({ ref, title, parentRef, parentTitle }) =>
   *     `${parentTitle ?? ""} › ${ref} ${title}`
   */
  tabTitle?: false | ((t: TabTitleInfo) => string);
};

/**
 * What a `tabTitle` function is handed. The parent fields are `null` without a
 * parent; `parentTitle` is also `null` when the tracker could not answer for
 * it, and is the parent's full title — shortening is the default's choice.
 */
export type TabTitleInfo = {
  ref: string;
  title: string;
  parentRef: string | null;
  parentTitle: string | null;
};
