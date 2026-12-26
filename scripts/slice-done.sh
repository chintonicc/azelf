#!/usr/bin/env bash
#
# Mark THIS slice finished, from inside its own worktree.
#
#   ./scripts/slice-done.sh
#   ./scripts/slice-done.sh -m "<report>"
#   ./scripts/slice-done.sh -F report.md
#   ./scripts/slice-done.sh -F - <<'EOF'            # the report from stdin
#   …
#   EOF
#   ./scripts/slice-done.sh --leave-conflict        # with or without a report
#   ./scripts/slice-done.sh --hand-over "<what a person has to do or decide>"
#
# WHY THIS EXISTS
# ---------------
# Landing has to happen in the main worktree, on master — git won't check out
# master in two places at once. So finishing a slice used to mean leaving the
# session, finding the other window, remembering the ticket number, and
# running slice-land.sh there. Four steps, three of them clerical.
#
# This is the one step that actually needs a human: saying "this is done".
# It writes a marker, and scripts/slice-run.ts picks it up, re-runs the gates
# itself, lands it and closes the ticket — which unblocks the next slice.
#
# WHAT IT IS, AND WHAT IT IS NOT
# ------------------------------
# It lands nothing itself. The judgement ("the ticket is actually
# implemented") stays here with you; the clerical work goes to the dispatcher.
# That split is the whole point: an agent can leave a branch committed, clean
# and gate-green while the ticket is half-built, and no automated check can
# tell the difference. This marker is you saying it isn't.
#
# But with a dispatcher running, this IS the act that lands: it rebases, gates
# and pushes the base branch on this marker, and on a repo whose base branch
# deploys, that push is the deploy. "Finished" and "may land" are one act
# here, on purpose — which is why, without --auto, it is a person's. A session
# whose turn is over and who is not that person says so with
# slice-finished.sh, which lands nothing and leaves this to you.
#
# If you're not running slice-run.ts, this prints the command to land by hand
# and changes nothing else.

set -euo pipefail

usage() {
  local me="${AZELF_INVOKED_AS:-$0}"
  {
    echo "usage: $me [-m <report> | -F <file>] [--leave-conflict]"
    echo "       $me --hand-over \"<what a person has to do or decide>\""
    echo "       -F - reads the report from stdin. The land puts it into the comment that"
    echo "       closes the ticket, with --leave-conflict too. --hand-over goes with neither"
    echo "       a report nor --leave-conflict: its reason is the whole message."
  } >&2
  exit 64
}

# --hand-over is the other way a slice stops: not done, but stuck on something
# only a person can do or decide (see below). Anything else is refused before a
# marker is written. This script used to ignore its arguments, so a mistyped flag
# marked the slice done, and under --auto that lands it.
handing_over=false
why=""
# --leave-conflict marks the slice done although its rebase conflicts (see
# "Refuse while the rebase conflicts" below).
leave_conflict=false
# -m and -F are slice-finished.sh's. The report is optional here, so what was
# passed is kept apart from what it says: an empty one is refused, none is not.
report=""
report_file=""
report_text_given=false
report_file_given=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --hand-over)
      handing_over=true
      shift
      # One of this script's own flags is not a reason.
      case "${1:-}" in
        --leave-conflict|-m|--message|-F|--file) ;;
        *)
          why="${1:-}"
          if [[ $# -ge 1 ]]; then shift; fi
          ;;
      esac
      ;;
    --leave-conflict)
      leave_conflict=true
      shift
      ;;
    -m|--message)
      [[ $# -ge 2 ]] || usage
      report="$2"
      report_text_given=true
      shift 2
      ;;
    -F|--file)
      [[ $# -ge 2 ]] || usage
      report_file="$2"
      report_file_given=true
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage
      ;;
  esac
done
if $handing_over && $leave_conflict; then
  echo "error: --hand-over and --leave-conflict exclude each other — one says a person is needed, the other that the slice is done." >&2
  usage
fi
if $handing_over && { $report_text_given || $report_file_given; }; then
  echo "error: --hand-over takes no report — put what the person has to know into its reason." >&2
  usage
fi
if $report_text_given && $report_file_given; then
  echo "error: -m and -F are two reports — pass one." >&2
  usage
fi
# The reason is the whole message to the person, so an empty one holds nothing.
if $handing_over && [[ -z "${why//[[:space:]]/}" ]]; then
  echo "error: --hand-over needs what a person has to do or decide, and where your work is." >&2
  echo "       it is all they are told: ./scripts/slice-done.sh --hand-over \"sign in to …, then …\"" >&2
  exit 64
fi
if $report_file_given; then
  if [[ "$report_file" == "-" ]]; then
    report="$(cat)"
  elif [[ -f "$report_file" ]]; then
    report="$(cat "$report_file")"
  else
    echo "error: no such file: $report_file" >&2
    exit 1
  fi
fi
# A match, not a `${report//…}`: macOS's bash 3.2 takes over a minute for that
# on 50,000 characters.
if { $report_text_given || $report_file_given; } && ! [[ "$report" =~ [^[:space:]] ]]; then
  echo "error: the report is empty. Say what you built, what you checked and what a person still has to do, or pass none." >&2
  exit 64
fi

worktree_root="$(git rev-parse --show-toplevel)"
branch="$(git rev-parse --abbrev-ref HEAD)"

# A slice worktree is a full checkout, so its own copy of the config is right
# here. cd first: slice-config.sh reads scripts/ relative to the cwd.
cd "$worktree_root"
source "scripts/slice-config.sh"

# The round-trip half of slice_branch_for. This is why branchPattern is
# validated to hold exactly one {n} — a pattern that can be built but not read
# back leaves this script unable to name the ticket it is finishing. What sits
# in the {n} is judged by the tracker's own id pattern, so this works for
# ENG-123 as well as 123 the day the tracker says so.
if ! ticket="$(slice_ticket_from_branch "$branch")"; then
  echo "error: '$branch' is not a slice branch (expected $SLICE_BRANCH_PATTERN)." >&2
  echo "       run this from inside a slice worktree." >&2
  exit 1
fi

# Keep the reports in these markers for the land, before they are deleted or
# written over (see slice-report.ts). Never in the way of what follows.
keep_reports() {
  bun "$SLICE_AZELF_DIR/scripts/slice-report.ts" keep "$worktree_root" "$@" ||
    echo "warning: couldn't keep the report in $* — the ticket closes without it." >&2
}

# ─── Handing the slice to a person ─────────────────────────────────────────
#
# For what no session can do for itself, and for a decision the ticket reserves
# for a person. The slice skill has the list ("If only a person can get you
# further"). On consumer-a one slice hung on a prompt from its database's MCP
# server, and one came up signed out of that server. Both ended their turns, as
# the skill says, and sat idle in their REPLs. The dispatcher waited on a live
# session and said nothing, and a person found each one by reading its tab.
#
# The hold is `azelf hold`'s, taken by the slice on itself, so the run says
# once who and why, and lands, relaunches and removes nothing until `azelf
# release`. "its session" is SESSION_HOLDER in slice-hold.ts: the run's line
# for such a hold also says what follows the release.
#
# .slice-interrupted goes with it, and no ready marker, because the work is
# not done. The dispatcher reads that marker as "stopped before it was done"
# (`autoFinished`), so after the release a session that has ended is started
# again, and its commits are not landed as the ticket. One still open in its
# tab is waited for, because .slice-live stays. A person who finishes the work
# by hand runs this script without the flag, and that ready marker lands it.
# A ready marker from an earlier run of this script goes, or the release
# would land the slice.
#
# No refusal below applies. A dirty tree, no commits or a conflict is what the
# person picks up.
if $handing_over; then
  session_pid="$(head -n 1 "$worktree_root/.slice-live" 2>/dev/null | tr -d '[:space:]' || true)"
  bun "$SLICE_AZELF_DIR/scripts/slice-run.ts" --hold "$ticket" --by "its session" --why "$why"
  # Not written again by a session that handed over before: the dispatcher reads
  # its age as when this session first asked, and looks for an answer since then.
  if [[ "$(head -n 1 "$worktree_root/.slice-interrupted" 2>/dev/null || true)" != "$session_pid" ||
    -z "$session_pid" ]]; then
    printf '%s\n' "$session_pid" >"$worktree_root/.slice-interrupted"
  fi
  # What it said when it was done before still belongs on the ticket.
  keep_reports .slice-ready-to-land .slice-finished
  rm -f "$worktree_root/.slice-ready-to-land"
  rm -f "$worktree_root/.slice-finished"
  echo "  end your turn — a person takes it from here"
  exit 0
fi

# Refuse on a dirty tree. A marker written over uncommitted work would land a
# branch that doesn't contain it, and the work would sit in a worktree that
# slice-land.sh then removes.
if [[ -n "$(git status --porcelain)" ]]; then
  echo "error: uncommitted changes in this worktree — nothing would land them." >&2
  echo "       commit first: ./scripts/session-commit.sh -y -m \"...\" <paths>" >&2
  echo >&2
  git status --short >&2
  exit 1
fi

# Counted against origin's base as well as the local one, as slice-session.sh
# counts a relaunch: a new worktree is cut from origin when the local base is
# behind it, and against the local base alone origin's commits read as this
# slice's own. On consumer-b that was "7 commit(s) to land" for one commit of
# work, and a session that then went looking for the six it had not written.
bases=("$SLICE_BASE_BRANCH")
if git show-ref --verify --quiet "refs/remotes/origin/$SLICE_BASE_BRANCH"; then
  bases+=("origin/$SLICE_BASE_BRANCH")
fi
to_land="$(git rev-list --count HEAD --not "${bases[@]}")"
if [[ "$to_land" == "0" ]]; then
  echo "error: $branch has no commits that aren't already on ${bases[*]} — nothing to land." >&2
  exit 1
fi
# Said when the two bases differ, because `git log $SLICE_BASE_BRANCH..HEAD`,
# which the start prompt points at, then shows more than this counted.
counted=""
# The newer of the two, which is what the land rebases onto. Local when they
# are equal or have diverged.
newest_base="$SLICE_BASE_BRANCH"
if [[ ${#bases[@]} -eq 2 ]]; then
  behind="$(git rev-list --count "$SLICE_BASE_BRANCH..origin/$SLICE_BASE_BRANCH")"
  if [[ "$behind" != "0" ]]; then
    counted=" — counted against origin/$SLICE_BASE_BRANCH; the local $SLICE_BASE_BRANCH is $behind commit(s) behind it, so git log $SLICE_BASE_BRANCH..HEAD shows more"
    if git merge-base --is-ancestor "$SLICE_BASE_BRANCH" "origin/$SLICE_BASE_BRANCH"; then
      newest_base="origin/$SLICE_BASE_BRANCH"
    fi
  fi
fi

# ─── Refuse while the rebase conflicts ─────────────────────────────────────
#
# The dispatcher says so in .slice-landed.md when another slice lands, but that
# note often arrives while the gates run, after the session has looked. On
# consumer-b three slices were marked done over a conflict that way, and it went
# to the resolver instead of the session that knows the change.
#
# Git is asked, and the note is not read: after a rebase the note still lists
# the conflict that is gone. This is the question `conflictBetween` in
# slice-run.ts asks: exit 0 is clean, 1 is a conflict, with the merged tree on
# line 1 and the files after it. Git also exits 1 for a ref it cannot merge, so
# a conflict is only one that starts with a tree. Any other answer (a git before
# 2.38, no common history) refuses nothing, because the land checks again.
#
# stderr is kept out of the answer, or a warning on it would push the tree off
# line 1 and a conflict would read as no answer.
ask_merge() {
  git -c core.quotePath=false merge-tree --write-tree --name-only --no-messages "$newest_base" HEAD
}
merge_status=0
merge_out="$(ask_merge 2>/dev/null)" || merge_status=$?
merge_first="${merge_out%%$'\n'*}"
if [[ "$merge_status" == "1" && "$merge_first" =~ ^[0-9a-f]{40,64}$ ]]; then
  conflicts="$(printf '%s\n' "$merge_out" | sed -e 1d -e '/^$/d' -e 's/^/         /')"
  if $leave_conflict; then
    echo "  the rebase onto $newest_base conflicts, and is left to the land:"
    printf '%s\n' "$conflicts"
  else
    # By the package's path where `azelf init` has not run since the shim exists.
    refresh="./scripts/slice-refresh.sh"
    if [[ ! -e "$refresh" ]]; then refresh="$SLICE_AZELF_DIR/scripts/slice-refresh.sh"; fi
    {
      echo "error: a rebase of $branch onto $newest_base conflicts in:"
      printf '%s\n' "$conflicts"
      echo "       you know this change best, so resolve it here:"
      echo "         git rebase $newest_base     # resolve, git add, git rebase --continue"
      echo "         $refresh     # installs and regenerates what the base brought; commit what it changed"
      echo "         ./scripts/slice-gates.sh"
      echo "         ./scripts/slice-done.sh"
      echo "       cannot resolve it? ./scripts/slice-done.sh --leave-conflict marks the slice"
      echo "       done anyway and leaves the conflict to the resolver at the land."
    } >&2
    exit 1
  fi
elif [[ "$merge_status" != "0" ]]; then
  # Asked once more for git's own words, which the first call dropped.
  merge_error="$(ask_merge 2>&1 >/dev/null || true)"
  echo "  note: git could not say whether the rebase onto $newest_base conflicts (${merge_error%%$'\n'*}) — the land checks it"
fi

# ─── Handing the worktree back ─────────────────────────────────────────────
#
# Two markers, written in this order on purpose.
#
# .slice-ready-to-land is the one slice-run.ts lands on. .slice-live is the one
# that says "a session is still open in here", and clearing it HERE rather than
# leaving it to slice-session.sh's EXIT trap is the point of this block.
#
# The trap only runs when the agent leaves its REPL, and a finished agent
# routinely does not. On one three-slice --auto wave, none of the three did:
# every slice ran this script, every slice was landed, every worktree was
# removed, and an hour later all three shells were still sitting in a directory
# that no longer existed. The marker whose whole job is "do not delete this
# worktree out from under someone" was present the entire time and stopped
# nothing, because it is in .git/info/exclude and `git worktree remove` reads
# an ignored file as no reason to refuse.
#
# Declaring the slice done ends the session's claim on the worktree, whether or
# not the REPL lingers. So the two markers are now mutually exclusive by
# construction, and the dispatcher can free the slot the moment you say done
# instead of waiting on a shell that will never exit.
#
# The PID is carried across rather than dropped: slice-land.sh reads it back to
# warn you by number when it is about to delete the working directory of a
# session that is still running. Empty when this is run outside a slice-session
# tab, which is fine — the warning simply has nothing to report.
#
# A second run finds no .slice-live, because the first one deleted it, and keeps
# the pid the first one wrote. On consumer-b's Backend #190 a land failed on the
# network, the session made a follow-up commit and said done again; the empty
# line 1 made slice-land.sh skip ending the agent, which sat an hour in a deleted
# directory.
live_marker="$worktree_root/.slice-live"
done_marker="$worktree_root/.slice-ready-to-land"
session_pid=""
# An `if`, not `[[ … ]] && session_pid=…`: under `set -e` an and-list whose
# left side is false exits 1 and takes the script with it, and "no marker" is
# the ordinary case when this is run outside a session tab.
if [[ -f "$live_marker" ]]; then
  session_pid="$(head -n 1 "$live_marker" | tr -d '[:space:]')"
elif [[ -f "$done_marker" ]]; then
  session_pid="$(head -n 1 "$done_marker" | tr -d '[:space:]')"
fi

# The report, for the comment that closes the ticket. Under --auto nobody reads
# the tab, and it closes at the land, so this is the only copy that lasts.
#
# Without -m or -F it is what the session wrote with slice-finished.sh, when a
# person releases that slice. A --stuck one is not used: it says what was in the
# way, not what lands. With neither, a second run keeps the first one's report,
# as it keeps the pid above.
#
# With .slice-live there too, the done marker is not from this session: a start
# writes the one, and this script deletes it when it writes the other. That
# report is kept as an earlier session's, whatever this one says.
if [[ -f "$live_marker" && -f "$done_marker" ]]; then
  keep_reports .slice-ready-to-land
fi
finished_marker="$worktree_root/.slice-finished"
if ! $report_text_given && ! $report_file_given; then
  if [[ -f "$finished_marker" ]]; then
    if [[ "$(sed -n 2p "$finished_marker" | tr -d '[:space:]')" == "finished" ]]; then
      report="$(tail -n +4 "$finished_marker")"
    fi
  elif [[ -f "$done_marker" && ! -f "$live_marker" ]]; then
    report="$(tail -n +4 "$done_marker")"
  fi
fi

# Line 2 is the commit this slice was declared done AT. Landing routinely
# rewrites it: the dispatcher rebases a branch that is behind base before it
# lands, which in any multi-slice wave is every slice after the first, so the
# SHA the agent knows stops being an ancestor of base the moment its work
# lands. Two sessions reasoned "my commit is not on base, so I have not landed"
# from exactly that on 2026-09-23. This is the one moment the pre-rebase head
# is still known, and slice-land.sh carries it into the ticket next to the SHA
# it actually landed as, so there is something true to compare against.
#
# Lines 1 and 2 are read by position, here, in slice-land.sh and in
# slice-run.ts. The report comes after them and a blank line.
#
# What the dispatcher noted of its own rebases since the last time goes first
# (LAND_BASE_RECORD in slice-run.ts): it counts from this declaration on, and the
# marker is what a dispatcher acts on.
rm -f "$(git rev-parse --path-format=absolute --git-path azelf-land-base)"
{
  printf '%s\n%s\n' "$session_pid" "$(git rev-parse HEAD)"
  if [[ -n "$report" ]]; then printf '\n%s\n' "$report"; fi
} >"$done_marker"
rm -f "$live_marker"
# The turn-is-over marker (slice-finished.sh) is superseded: this slice is to
# land now, not waiting for a person.
rm -f "$finished_marker"

echo "✓ $(slice_ref "$ticket") marked done ($to_land commit(s) to land)$counted"
if [[ -n "$report" ]]; then echo "  its report goes into the comment that closes the ticket"; fi
if [[ -s "$(git rev-parse --path-format=absolute --git-path azelf-reports)" ]]; then
  echo "  what earlier sessions of this ticket reported goes there too"
fi
echo
echo "  slice-run.ts will re-run the gates, land it, and close the ticket."
echo "  not running slice-run.ts? land it by hand from the main worktree:"
echo "      ./scripts/slice-land.sh $ticket"
