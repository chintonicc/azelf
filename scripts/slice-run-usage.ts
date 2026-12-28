/**
 * The dispatcher's flags, and the usage it prints for `azelf run --help`.
 *
 * A module of its own because it must load without a `slice.config.ts`:
 * slice-run.ts reads the config at import time, so `bin/azelf.ts` answers
 * `azelf run --help` from here without starting it. slice-run.ts answers the
 * same flags from the same text, for when it is run through its shim.
 */

export const USAGE = `usage: azelf run [flags] [ticket…]

  azelf run                  plan, confirm, then run to completion
  azelf run --plan           print the dependency tree and stop
  azelf run 9 10 11 12       an explicit ticket set
  azelf run --parent 206     the ready tickets under one parent (its
                             sub-issues, or a ## Parent section naming it);
                             children labelled later join the run
  azelf run -y               start without asking to proceed (also --yes)
  azelf run --max 2          cap concurrent sessions; one that waits on a held
                             DB lock does not count
  azelf run --interval 10    seconds between rounds (default 30)
  azelf run --once           one round, then exit
  azelf run --auto           land without waiting for slice-done.sh
  azelf run --no-start       land at a bare prompt instead of starting work
  azelf run --review         review each slice before landing (implied by --auto)
  azelf run --auto --no-review   opt out of the review --auto implies
  azelf run --auto-resolve       hand a rebase conflict to the agent without
                             asking (implied by --auto)
  azelf run --no-auto-resolve    never let an agent resolve a rebase conflict
  azelf run --no-ci          skip the gates that wait for CI (ciRuns) in this
                             run; each land is noted in
                             .slice-reviews/landed-without-ci.md
  azelf run --gates 12       run the landing gates on slice 12, land nothing
  azelf run --gates          the same for the slice whose worktree you are in
  azelf run --gates --no-lock    without waiting for the gate lock (azelf gates)
  azelf run --gates --keep-going   go on after a red gate and report every one
  azelf run --gates --at-commit    the atCommit gates of the slice here, as a
                             warning: always exits 0 (session-commit.sh runs it)
  azelf run --on-base [12] -- <cmd…>   run <cmd> at slice 12's merge base, in
                             an installed throwaway checkout; the result goes to
                             .slice-baseline (azelf on-base)
  azelf run --refresh [12]   after a rebase by hand: install and run the refresh
                             steps for what the base brought (azelf refresh)
  azelf run --retry 12       retry parked slice 12 in the running dispatcher
  azelf run --relaunch 12    send slice 12 back to a session, with the red
                             gate's output or the review's finding (azelf
                             relaunch)
  azelf run --hold 12 [--by <who>] [--why <text>]
                             hold slice 12's worktree for work by hand: nothing
                             lands, relaunches or removes it (azelf hold)
  azelf run --release 12     give a hold back (azelf release)
  azelf run --drain [12] [--off]
                             the running dispatcher finishes what has a
                             worktree, starts nothing new, and ends; --off
                             takes that back. With several runs, 12 is a
                             ticket of the one meant (azelf drain)
  azelf run --first 12 14    the running dispatcher takes these first, in this
                             order, and what blocks them before them: for the
                             next free slot and the next land (azelf first)
  azelf run --stop [12]      stop the running dispatcher after its round, a gate
                             or a land in progress included; its sessions keep
                             running. With several runs, 12 is a ticket of the
                             one meant (azelf stop)
  azelf run --sync-edges [-y]    write the edges the bodies claim, then stop
  azelf run --ignore-body-blockers   dispatch although a body names a blocker
                             the tracker has no edge for
  azelf run --help           this (also -h)

Without --auto a session stops when it is finished. Run ./scripts/slice-done.sh
inside it to release it: the dispatcher then re-runs the gates, lands it, pushes
the base branch, closes the ticket and the slice's tab, and starts whatever
that unblocked. ./scripts/slice-run.ts takes the same flags.`;

/** The flags that take the argument after them. */
export const VALUE_FLAGS = new Set([
  "--max",
  "--parent",
  "--interval",
  "--retry",
  "--relaunch",
  "--hold",
  "--release",
  "--by",
  "--why",
]);

const FLAGS = new Set([
  ...VALUE_FLAGS,
  "-h",
  "--help",
  "-y",
  "--yes",
  "--plan",
  "--once",
  "--auto",
  "--no-start",
  "--review",
  "--no-review",
  "--auto-resolve",
  "--no-auto-resolve",
  "--no-ci",
  "--gates",
  "--on-base",
  "--refresh",
  "--drain",
  "--first",
  "--stop",
  "--off",
  "--no-lock",
  "--keep-going",
  "--at-commit",
  "--sync-edges",
  "--ignore-body-blockers",
]);

export const wantsHelp = (argv: string[]): boolean =>
  argv.includes("-h") || argv.includes("--help");

/**
 * The first argument that looks like a flag and is not one, or null. Letting
 * those through is what once turned `--help` into a full plan and a
 * `proceed?`: every flag is read with `includes`, so a misspelt one is simply
 * never asked about. A value flag's argument is skipped, so `--max -1` is
 * left to --max.
 */
export function unknownFlag(argv: string[]): string | null {
  for (const [i, a] of argv.entries()) {
    if (!a.startsWith("-") || FLAGS.has(a)) continue;
    if (VALUE_FLAGS.has(argv[i - 1] ?? "")) continue;
    return a;
  }
  return null;
}
