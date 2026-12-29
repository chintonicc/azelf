#!/usr/bin/env bash
#
# Prep an isolated git worktree for one slice of a plan, then hand control to
# an interactive agent session inside it.
#
#   ./scripts/slice-session.sh 123
#
# When the session is done, mark it with scripts/slice-done.sh (or land it by
# hand with scripts/slice-land.sh) — this script only preps and launches, it
# never merges (see docs/adr/0001).
#
# See docs/adr/0001-parallel-slice-sessions.md for the design and the
# alternatives it rejects (mattpocock/sandcastle, sandvault, headless
# orchestration, PR gating).
#
# WHY THIS EXISTS
# ---------------
# Running several vertical slices concurrently, each as its own Claude Code
# session, means several git worktrees can exist side by side. Two things
# this repo has already been burned by make that risky without help: git-tree
# races between concurrent sessions (session-commit.sh handles the commit
# side of that) and concurrent Supabase schema changes against a live
# project with no PITR (db-lock-check.sh, shared with session-commit.sh so
# the identical check runs at launch AND at merge).
#
# This script only does the prep: validate the ticket, say who holds the DB
# lock if anyone does, create the worktree, provision it, and launch an
# interactive agent session inside it. You drive that
# session and commit with session-commit.sh yourself; once you're done,
# scripts/slice-land.sh fast-forwards the branch onto master and cleans up —
# there is no auto-merge here, by design (see the ADR's "orchestration
# style" decision).
#
# WHAT HAPPENED TO THE SANDBOX
# ---------------------------
# This script used to choose a sandbox tier and write a ~90-line Seatbelt
# profile for @anthropic-ai/sandbox-runtime. It is gone: macOS-only, pinned to
# that tool's 0.0.75 settings schema, tuned to one machine's toolchain layout,
# and documented in its own comments as breaking interactive input — so the
# recommended state was already "off". `wrapCommand` in slice.config.ts is the
# seam that replaced it; supply your own profile.
#
# One finding from that era is worth keeping, because it explains the line
# below that would otherwise look arbitrary. Under Seatbelt, `gh` could not
# work at all: it is a Go binary, Go on macOS verifies TLS through the system
# verifier, and that needs the `trustd` mach service Seatbelt blocks
# (`x509: OSStatus -26276`). Any wrapper that restricts the network is liable
# to break the tracker the same way.
#
# So the FIRST thing a slice needs — its own ticket — is fetched out here,
# before any wrapper is entered, and written to `.slice-ticket.md` in the
# worktree. Without that a slice under a restrictive wrapper opens with a
# hand-paste of the ticket body, which is the whole point of the tooling
# defeated at step one.

set -euo pipefail

prep_only=false
dispatched=false
autostart=true
self_land=false
named=false
provision=false
effort=""
ticket=""

usage() {
  echo "usage: ${AZELF_INVOKED_AS:-$0} <ticket-id> [--no-start] [--prep-only] [--self-land] [--effort <level>] [--provision]" >&2
  exit 64
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    # Land at a bare prompt instead of starting work immediately.
    --no-start) autostart=false; shift ;;
    # Build the worktree and stop, without launching a session. Used by
    # slice-run.ts to prep several slices SERIALLY before opening any tabs:
    # concurrent `git worktree add` against one repo contends on ref locks,
    # and three simultaneous `bun install`s are a needless spike. The tab it
    # then opens re-runs this script in full, which is idempotent — the
    # worktree is reused, .env is already there, bun install no-ops warm — so
    # there is still exactly one launch path rather than two that can drift.
    --prep-only) prep_only=true; shift ;;
    # With --prep-only, from slice-run.ts: the dispatcher launches the slice
    # itself on its next line, so the prep does not say "not launched" or how
    # to launch it. Not in the usage line; a person has no use for it.
    --dispatched) dispatched=true; shift ;;
    # Ask the slice to mark ITSELF done and exit when it finishes. Passed by
    # slice-run.ts only under --auto, because it is the same judgement call
    # --auto already makes: without it, --auto cannot progress unattended at
    # all. Nothing else runs slice-done.sh, so the dispatcher waits forever on
    # a session that has nothing left to do. See the ADR for why this is off
    # by default.
    #
    # The "and exit" half is a request, not a mechanism — agents routinely
    # ignore it and leave the REPL open. That is why slice-done.sh clears the
    # liveness marker itself rather than relying on this script's EXIT trap.
    --self-land) self_land=true; shift ;;
    # From slice-run.ts, for a ticket named on its command line without the
    # ready label: the plan said it runs because it was named, so the label
    # check below is skipped. The open-state and blocker checks are not, and
    # a ticket carrying humanLabel is refused with it all the same. Not in
    # the usage line, like --dispatched.
    --named) named=true; shift ;;
    # The level the agent works at, under `effort` in slice.config.ts. From
    # slice-run.ts, which decides it; started by hand without it, the session
    # gets the level kept with the worktree, or the ticket's own.
    --effort)
      effort="${2:-}"
      case "$effort" in
        low | medium | high | xhigh | max) shift 2 ;;
        *) echo "--effort takes low, medium, high, xhigh or max" >&2; usage ;;
      esac
      ;;
    # `azelf provision`: bring an existing worktree back to what a prep leaves,
    # and stop. For one re-added by hand with `git worktree add`, which has
    # none of the provisionCopy files, no node_modules and no ticket brief; on
    # consumer-a one came back that way after a session removed it mid
    # re-port. Re-adds the worktree from the branch if git no longer lists it,
    # copies what is missing (never over what is there), installs, rewrites
    # the briefs. No ticket checks — the ticket was started once already —
    # no .slice-flags, and no launch. Allowed under a hold; refused while a
    # session is running in the worktree, whose files would change under it.
    --provision) provision=true; shift ;;
    -h|--help) usage ;;
    -*) echo "unknown option: $1" >&2; usage ;;
    *)
      [[ -z "$ticket" ]] || usage
      ticket="$1"
      shift
      ;;
  esac
done

[[ -n "$ticket" ]] || usage

# ─── What the dispatcher is told about this start ───────────────────────
# A start that ended before its agent was open used to say why in its tab and
# nowhere else, and the dispatcher opened the next tab two minutes later, for as
# long as the run went on. So a start keeps a record that scripts/slice-start.ts
# reads: `starting` from the claim on, and `failed <exit code>` with the last lines
# of its error output when it ends before its agent is open. A refusal made on
# purpose is one of those too.
#
# An agent that ends with an error as soon as it is opened did not come up either:
# a command that is not there, a flag it does not know. So the record is
# `open <time>` while the agent runs, and only from that time on does it say that
# the agent came up. `agent <exit code>`, with its error output, is one that ended
# with an error before then, and `open` alone one that ended otherwise. See
# "Did it come up?" at the end.
#
# .slice-live cannot say it: it is there from the claim on, so a start that is
# about to fail looks like a session until it does.
#
# In the worktree's own git dir, like azelf-base below. Not for a prep or a
# provision: the dispatcher sees how those end.
records=true
if $prep_only || $provision; then records=false; fi
# A prep of the dispatcher's says why it failed too, in a file in the common git
# dir: its worktree goes, and the git dir of that with it. slice-start.ts reads it
# (`prepSaid`).
prep_says=false
if $prep_only && $dispatched; then prep_says=true; fi
agent_open=false
# Who ended the start, as the record says it: this script, or the agent.
failed_by="failed"
# The end of the agent's error output, where it is not in $said_dir.
said=""
# The seconds after which an agent that ends with an error had come up. A variable
# so a test can make it short.
readonly UP_AFTER="${SLICE_UP_AFTER_SECONDS:-30}"
# From the launch until the agent has ended with 0. See `mark_unfinished`.
unfinished=false
claimed=false
worktree_path=""
# Until the config has named the worktree, it is the directory every launcher
# starts this in.
started_in="$PWD"

# The record's path is asked for once. After the agent this runs no command at all:
# whoever ended the agent has signalled every child of this script.
record=""
record_of=""
record_start() { # <the record's first line>, then the error output, or the exit code after `open`
  local dir="${worktree_path:-$started_in}" live=""
  $records && [[ -d "$dir" ]] || return 0
  if [[ "$record_of" != "$dir" ]]; then
    record="$(git -C "$dir" rev-parse --path-format=absolute --git-path azelf-start 2>/dev/null)" || return 0
    record_of="$dir"
  fi
  # Started by hand in the main checkout, with a config that does not load.
  [[ "$record" == */worktrees/*/azelf-start ]] || return 0
  # Another session has the slice, and the record is that one's.
  if [[ -f "$dir/.slice-live" ]]; then read -r live <"$dir/.slice-live" || true; fi
  [[ -z "$live" || "$live" == "$$" ]] || return 0
  printf '%s\n' "$@" >"$record" 2>/dev/null || true
}

# The error output goes to the tab as before, and through `tee` into a file. A
# fifo with a job on it and not `2> >(tee …)`, because bash 3.2 does not say
# which process that is, and its last lines have to be in the file before they
# are read. Opened for both ways first: neither end then waits for the other.
#
# Not a child of this script: a land, a relaunch and the dispatcher end an agent by
# a signal to every child of its session. Without `tee` at the other end, bash's
# own word on the agent that was ended would then end this script as well.
#
# Without a place for the file the start goes on, and its record has no text.
said_dir=""
tee_pid=""
keep_errors() {
  said_dir="$(mktemp -d "${TMPDIR:-/tmp}/azelf-start.XXXXXX" 2>/dev/null)" || { said_dir=""; return 0; }
  if ! mkfifo "$said_dir/fifo" 2>/dev/null; then
    rm -rf "$said_dir"
    said_dir=""
    return 0
  fi
  exec 8>&2 9<>"$said_dir/fifo" 7<"$said_dir/fifo"
  tee_pid="$(tee -a "$said_dir/said" <&7 >&8 2>/dev/null 7<&- 8>&- 9>&- & echo $!)"
  exec 2>"$said_dir/fifo" 7<&- 9>&-
}
# Gives the tab its error output back, and waits until the last of it is written.
# The wait has an end, because something an install left running can hold the fifo
# open. None once an agent came up: nobody reads the file then, and whoever ends
# the children of this script would end the wait, and the script with it.
errors_back() {
  local i
  [[ -n "$tee_pid" ]] || return 0
  exec 2>&8 8>&-
  if ! $agent_open; then
    for ((i = 0; i < 20; i++)); do
      kill -0 "$tee_pid" 2>/dev/null || break
      sleep 0.05
    done
  fi
  tee_pid=""
}

# .slice-interrupted says that what is in this worktree is not a finished ticket:
# without it, --auto lands a slice that has commits, a clean tree and no session
# (`autoFinished` in slice-run.ts). One that is there stays, since its first line
# says more: `relaunch`, or the pid of a session that handed its slice over.
mark_interrupted() { # <first line>
  if [[ -d "$worktree_path" && ! -e "$worktree_path/.slice-interrupted" ]]; then
    printf '%s\n' "$1" 2>/dev/null >"$worktree_path/.slice-interrupted" || true
  fi
}
# For an agent that did not end with 0, whenever that was: a crash, a kill, Ctrl-C,
# a closed tab. The last two end this script as well, so it is done on its way out
# and not after the launch. Its shell can also outlive the agent, and then
# .slice-live goes in good order and says nothing of the crash.
#
# Not for an end that azelf caused, nor after the session was done. It has given
# .slice-live away then: slice-done.sh and `azelf relaunch` delete it, a new session
# writes its own, and a land removes the worktree. One that waits for the DB lock
# has .slice-lock-wait, which keeps the slice from landing too.
#
# No command is run here, for the reason `record_start` gives.
mark_unfinished() {
  local live=""
  if [[ -f "$live_marker" ]]; then read -r live 2>/dev/null <"$live_marker" || true; fi
  if [[ "$live" == "$$" && ! -e "$worktree_path/.slice-lock-wait" ]]; then
    mark_interrupted "$$"
  fi
}

# The code can be 0 for a start that failed: bash 3.2 has forgotten it here
# after an unbound variable. That the agent was not open is what counts.
on_exit() {
  local code=$?
  errors_back
  if $records && ! $agent_open; then
    if [[ -n "$said_dir" ]]; then said="$(tail -n 15 "$said_dir/said" 2>/dev/null || true)"; fi
    record_start "$failed_by $code" "$said"
  fi
  if $prep_says && [[ $code -ne 0 && -n "$said_dir" && -n "${_slice_common:-}" ]]; then
    tail -n 15 "$said_dir/said" >"$_slice_common/azelf-prep-$ticket" 2>/dev/null || true
  fi
  if [[ -n "$said_dir" ]]; then rm -rf "$said_dir"; fi
  # Before .slice-live goes: a round between the two would see neither.
  if $unfinished; then mark_unfinished; fi
  if $claimed; then remove_own_live_marker; fi
}
trap on_exit EXIT
if $records || $prep_says; then keep_errors; fi

# The CONSUMER repo's root — not this package's.
#
# This used to be `dirname "$0"/..`, which was right for exactly as long as the
# script lived inside the repo it operated on. Installed as a dependency and
# reached through a generated shim, `$0` is the file in
# `node_modules/@chintonicc/azelf/scripts/`, so that expression resolved to the
# PACKAGE root — and this script would have gone on to commit, land or build a
# worktree in there. It fails silently in the worst way: every path is valid,
# just wrong.
#
# git answers it instead, from the working directory, and `--git-common-dir`
# means a slice worktree resolves to the MAIN checkout rather than to itself.
# That is the same rule the TypeScript loader uses; see its findRepoRoot.
# -P to match git's own canonicalized worktree paths, which
# `git worktree list --porcelain` always prints resolved.
_slice_common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [[ -z "$_slice_common" ]]; then
  echo "error: not inside a git repository — run this from a checkout." >&2
  exit 1
fi
repo_root="$(cd "$(dirname "$_slice_common")" && pwd -P)"

# A slice worktree is a full checkout, so THIS SCRIPT exists inside every one
# of them — and running that copy used to derive the repo root from its own
# location, i.e. the worktree. From consumer-a-ticket-9 it computed a worktree
# path of `consumer-a-ticket-9-ticket-9`, missed the reuse check, and tried to add
# a second worktree on a branch already in use:
#
#   fatal: 'ticket/9' is already used by worktree at '…/consumer-a-ticket-9'
#
# Which is precisely what you hit if you re-run a session from inside its own
# tab. Resolve to the MAIN worktree instead of refusing: relaunching from
# inside a slice is a reasonable thing to want, and from there the ordinary
# reuse path does exactly the right thing.
common_dir="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [[ -n "$common_dir" ]]; then
  main_root="$(cd "$(dirname "$common_dir")" && pwd -P)"
  if [[ "$main_root" != "$repo_root" ]]; then
    echo "note: run from inside a slice worktree — using the main worktree at $main_root"
    repo_root="$main_root"
  fi
fi

cd "$repo_root"

# Config first: db-lock-check.sh reads SLICE_EXCLUSIVE_LOCK_PATHS from it.
source "$repo_root/scripts/slice-config.sh"
source "$repo_root/scripts/db-lock-check.sh"

# What a ticket id looks like is the tracker's call (`^[0-9]+$` on GitHub),
# which is why this check waits for the config rather than sitting with the
# other argv checks above. Nothing stateful happened in between.
if ! slice_is_ticket_id "$ticket"; then
  echo "error: '$ticket' is not a $SLICE_TRACKER_NAME ticket id (expected $SLICE_TICKET_ID_PATTERN)." >&2
  exit 64
fi
ticket_ref="$(slice_ref "$ticket")"
branch="$(slice_branch_for "$ticket")"
worktree_path="$(slice_worktree_for "$ticket")"

# ─── A hold ─────────────────────────────────────────────────────────────
# Someone is working in it by hand (`azelf hold`, or any git lock on it): a
# session opened there would work on top of them. Provisioning is not a
# session, and is how a hand re-port gets its files back. See
# scripts/slice-hold.ts.
if ! $provision && hold="$(bun "$SLICE_AZELF_DIR/scripts/slice-hold.ts" describe "$worktree_path" "$ticket")"; then
  echo "error: $ticket_ref is $hold first. A held worktree gets no session; azelf provision $ticket provisions it without one." >&2
  exit 1
fi

if $provision; then
  if ! git worktree list --porcelain | grep -qx "worktree $worktree_path" &&
    ! git show-ref --verify --quiet "refs/heads/$branch"; then
    echo "error: $ticket_ref has neither a worktree nor a branch '$branch' — nothing to provision. azelf run $ticket starts it." >&2
    exit 1
  fi
fi

# ─── Claim the slice ─────────────────────────────────────────────────────
# A session is running here already: refused, for a session as for a provision,
# because two agents would work the same uncommitted files. Frontend #136 on
# consumer-b came to that from the other side, an old tab deleting a newer
# marker; this is the door a hand-started session walks through.
#
# The same test the dispatcher makes (isSessionOf in slice-run.ts): the marker's
# pid must still be a slice-session.sh with this ticket on its command line,
# because a crash leaves the marker behind and a pid can be reused by anything,
# another ticket's session included. Before anything in the worktree is touched.
#
# The check and the marker are ONE step: this run writes .slice-live with its
# pid right here, created only if it is not there (`set -C`), before the ticket
# checks. They used to be four hundred lines apart, with five calls through the
# tracker in between. On consumer-b's Backend #227 the Mac slept on battery
# right after a run passed the check, sixteen minutes went by before it wrote
# its marker, and a second run that started in that time found none. Both
# started an agent in the same worktree. Now the second finds the first's pid
# and is refused. A run that is refused later (the ticket is closed, a blocker
# is open), and every --prep-only, leaves no marker: `on_exit` removes what was
# claimed. --provision is not a session and claims nothing.
#
# A worktree that does not exist yet is claimed right after `git worktree add`
# below: no session can be in a worktree that is not there.
live_marker="$worktree_path/.slice-live"
remove_own_live_marker() {
  if [[ "$(head -n 1 "$live_marker" 2>/dev/null | tr -d '[:space:]')" == "$$" ]]; then
    rm -f "$live_marker"
  fi
}
refuse_if_live() {
  local pid cmd
  pid="$(head -n 1 "$live_marker" 2>/dev/null | tr -d '[:space:]' || true)"
  if [[ "$pid" =~ ^[0-9]+$ && "$pid" != "$$" ]]; then
    cmd="$(ps -ww -o command= -p "$pid" 2>/dev/null || true)"
    if [[ "$cmd" == *slice-session* && " $cmd " == *" $ticket "* ]]; then
      echo "error: a session is running in $worktree_path (pid $pid) — its files would change under it. End it first." >&2
      exit 1
    fi
  fi
}
# A marker whose session is gone is taken over, and once more if it comes back
# without one. Its pid goes to .slice-interrupted first, which is what the
# dispatcher writes when it finds one: a run that is refused after this must
# not take the evidence of a crash with it. A session that starts clears it,
# as below.
#
# The record says `starting` before the marker is there: a round that saw the
# marker without it would take this start for a session that came up.
claim_slice() {
  local stale
  for _ in 1 2; do
    if [[ ! -e "$live_marker" ]]; then record_start starting; fi
    if (set -C; printf '%s\n' "$$" >"$live_marker") 2>/dev/null; then
      claimed=true
      return 0
    fi
    [[ -e "$live_marker" ]] || continue
    refuse_if_live
    stale="$(head -n 1 "$live_marker" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$stale" =~ ^[0-9]+$ && ! -e "$worktree_path/.slice-interrupted" ]]; then
      printf '%s\n' "$stale" >"$worktree_path/.slice-interrupted"
    fi
    rm -f "$live_marker"
  done
  refuse_if_live
  echo "error: couldn't claim $worktree_path for this session: $live_marker could not be written. Run it again." >&2
  exit 1
}
if $provision; then
  refuse_if_live
elif git worktree list --porcelain | grep -qx "worktree $worktree_path" && [[ -d "$worktree_path" ]]; then
  claim_slice
fi

# ─── Validate the ticket ────────────────────────────────────────────────
if ! $provision; then
  echo "── checking ticket $ticket_ref ─────────────────────"

  # A marker launcher's session starts with no flags and reads the rest from
  # .slice-flags further down, after this check. --named has to be known here,
  # so it alone is read early. Only ever to turn it on, as below.
  if ! $named && grep -qx -- "--named" "$(slice_worktree_for "$ticket")/.slice-flags" 2>/dev/null; then
    named=true
  fi

  # Through the tracker bridge, not gh: the loader answers `state<TAB>ready<TAB>
  # human<TAB>title`, with `ready` and `human` already decided against
  # readyLabel and humanLabel. (That also retires the jq program the label used
  # to be interpolated into.) On failure the bridge prints why on stderr and
  # nothing on stdout.
  issue_tsv=$(slice_tracker_get "$ticket" 2>&1) || {
    echo "error: couldn't fetch $ticket_ref from $SLICE_TRACKER_NAME:" >&2
    echo "$issue_tsv" >&2
    exit 1
  }
  IFS=$'\t' read -r state has_label is_human title <<<"$issue_tsv"

  if [[ "$state" != "open" ]]; then
    echo "error: $ticket_ref is $state, not open." >&2
    exit 1
  fi
  if [[ "$is_human" == "true" ]]; then
    echo "error: $ticket_ref is labelled $SLICE_HUMAN_LABEL — a person does this one, not a session." >&2
    exit 1
  fi
  # The label decides whether a ticket starts. With a worktree there it has
  # started ($claimed: this script claimed it above), so taking the label off
  # does not stop a relaunch, nor a session whose prep was just before.
  if [[ "$has_label" != "true" ]] && ! $named && ! $claimed; then
    echo "error: $ticket_ref is missing the '$SLICE_READY_LABEL' label." >&2
    echo "       run /mattpocock-skills:triage or /mattpocock-skills:to-tickets on it first." >&2
    exit 1
  fi

  # A COUNT, so the numeric guard here is right and stays: the bridge filters
  # the blocker list to the still-open ones with the same rule slice-run.ts
  # uses (openBlockers in slice-tracker.ts), and this script only ever needs
  # how many. Anything but digits means the bridge failed and printed why.
  blocked_by=$(slice_tracker_open_blockers "$ticket" 2>&1)
  if [[ ! "$blocked_by" =~ ^[0-9]+$ ]]; then
    echo "error: couldn't read the blocker count for $ticket_ref from $SLICE_TRACKER_NAME:" >&2
    echo "$blocked_by" >&2
    exit 1
  fi
  if [[ "$blocked_by" -gt 0 ]]; then
    echo "error: $ticket_ref still has $blocked_by open blocker(s) — not ready yet." >&2
    exit 1
  fi

  if [[ "$has_label" == "true" ]]; then
    echo "✓ $ticket_ref \"$title\" is $SLICE_READY_LABEL with no open blockers"
  elif $named; then
    echo "✓ $ticket_ref \"$title\" has no open blockers — not labelled $SLICE_READY_LABEL, run because it was named"
  else
    echo "✓ $ticket_ref \"$title\" has no open blockers — not labelled $SLICE_READY_LABEL, run because its worktree is already there"
  fi
fi

# ─── startCheck ─────────────────────────────────────────────────────────
# The project's own condition for a start. The dispatcher asks it before it
# calls this, and lets a refused ticket wait. Here a person decided, so what the
# check says is printed and nothing is refused. Not for a ticket that has a
# worktree: it has started. Empty from a bridge that predates the key: this
# script can be a worktree's own copy, and the bridge is the main checkout's.
if [[ -n "${SLICE_HAS_START_CHECK:-}" ]] && ! $provision && ! $dispatched && ! $claimed; then
  bun "$SLICE_AZELF_DIR/scripts/slice-start-check.ts" --by-hand "$ticket" ||
    echo "warning: startCheck could not be asked for $ticket_ref." >&2
fi

# ─── DB lock ────────────────────────────────────────────────────────────
# A notice, not a refusal. This used to exit here while any other worktree
# held a migration, on the theory that a slice which could not commit one
# should not start. Now that the lock is a claim taken before the DDL
# (scripts/db-lock.sh), starting is safe: a slice that needs the lock is
# refused at `claim`, commits what it has outside those paths, and exits for
# the dispatcher to relaunch once the lock is free — and a slice that never
# touches them was being held back for nothing. The dispatcher calls this
# with --prep-only for every ticket it starts, so a refusal here would still
# stall the whole wave on one holder, which is the failure this replaced.
holder=$(db_lock_holder "$branch") || true
if [[ -n "$holder" ]]; then
  # Verbatim: with more than one holder the text carries the way out.
  echo "⚠️  DB lock held by:"
  printf '%s\n' "$holder" | sed 's/^/       /'
  echo "       this slice must not touch ${SLICE_EXCLUSIVE_LOCK_PATHS[*]} until it is free;"
  echo "       ./scripts/db-lock.sh claim will refuse until then."
fi

# ─── Create the worktree ────────────────────────────────────────────────
# Whether this run made the branch from the base, so nothing is on it yet.
cut_new=false
# Whether the worktree was there before this run.
reused=false
if git worktree list --porcelain | grep -qx "worktree $worktree_path"; then
  reused=true
  echo "✓ worktree already exists at $worktree_path — reusing it"
elif git show-ref --verify --quiet "refs/heads/$branch"; then
  git worktree add "$worktree_path" "$branch"
  echo "✓ created worktree at $worktree_path on existing local branch $branch"
else
  # Said first: on a large repository this is minutes with nothing printed.
  echo "  fetching origin/$SLICE_BASE_BRANCH …"
  fetch_err=$(git fetch origin "$SLICE_BASE_BRANCH" 2>&1) || {
    echo "error: couldn't fetch origin/$SLICE_BASE_BRANCH:" >&2
    echo "$fetch_err" >&2
    exit 1
  }
  git fetch origin "$branch" 2>/dev/null || true
  if git show-ref --verify --quiet "refs/remotes/origin/$branch"; then
    git worktree add "$worktree_path" -b "$branch" "origin/$branch"
    echo "✓ created worktree at $worktree_path, resuming previously-pushed branch origin/$branch"
  else
    # Cut from what will land. A land rebases onto LOCAL $SLICE_BASE_BRANCH
    # and pushes it, so commits that are only local go out with the first
    # land either way. Cut from origin, a slice did not have them: a ticket
    # whose file was changed two local commits ago was written against the
    # old file. So local when it is ahead, origin when local is behind (it
    # catches up at the next land's rebase), and nothing when the two have
    # diverged, because no land could push.
    cut_from="origin/$SLICE_BASE_BRANCH"
    cut_note=""
    local_base="refs/heads/$SLICE_BASE_BRANCH"
    origin_base="refs/remotes/origin/$SLICE_BASE_BRANCH"
    if git show-ref --verify --quiet "$local_base"; then
      if git merge-base --is-ancestor "$origin_base" "$local_base"; then
        cut_from="$local_base"
        ahead=$(git rev-list --count "$origin_base..$local_base")
        if [[ "$ahead" -gt 0 ]]; then
          cut_note=", from local $SLICE_BASE_BRANCH ($ahead commit(s) ahead of origin — the first land pushes them)"
        fi
      elif ! git merge-base --is-ancestor "$local_base" "$origin_base"; then
        echo "error: $SLICE_BASE_BRANCH and origin/$SLICE_BASE_BRANCH have diverged ($(git rev-list --count "$origin_base..$local_base") and $(git rev-list --count "$local_base..$origin_base") commits), so no land could push." >&2
        echo "       $SLICE_BASE_BRANCH is at $(git rev-parse --short "$local_base"), origin/$SLICE_BASE_BRANCH at $(git rev-parse --short "$origin_base"). Pull or rebase $SLICE_BASE_BRANCH first; no worktree was created." >&2
        exit 1
      fi
    fi
    git worktree add "$worktree_path" -b "$branch" "$cut_from"
    cut_new=true
    echo "✓ created worktree at $worktree_path on new branch $branch$cut_note"
  fi
fi
# The claim the worktree could not take at the top, because it was not there.
if ! $claimed && ! $provision; then
  claim_slice
fi
# No agent has been open here since this prep, so commits that are on the branch
# are not a finished ticket: the worktree was removed in the middle of one, or the
# branch came from origin. Deleted right before the agent opens, so a start that
# fails and a tab that never opens leave it. Not for a provision, which starts
# nothing: a person who repairs a slice by hand gets the worktree back with it, and
# their commits land.
if ! $provision; then mark_interrupted prep; fi

# ─── Provision ───────────────────────────────────────────────────────────
# git worktree add never populates gitignored files (.env, node_modules) —
# without this the handed-off session can't run bun/expo or reach Supabase.
# WHICH files, and why each one is load-bearing, is in slice.config.ts under
# provisionCopy; this loop only carries them across.
#
# Never overwrites: a worktree that already has one has usually had it edited
# on purpose. Missing sources are skipped silently — a file that isn't in the
# main checkout was not needed.
#
# The count guard is not decoration: macOS ships bash 3.2, where expanding an
# EMPTY array as "${arr[@]}" under `set -u` is an unbound-variable error rather
# than nothing. provisionCopy: [] is a legitimate config.
echo "── provisioning worktree ─────────────────────────"
if [[ ${#SLICE_PROVISION_COPY[@]} -gt 0 ]]; then
  for provision_file in "${SLICE_PROVISION_COPY[@]}"; do
    if [[ -f "$repo_root/$provision_file" && ! -e "$worktree_path/$provision_file" ]]; then
      mkdir -p "$(dirname "$worktree_path/$provision_file")"
      cp "$repo_root/$provision_file" "$worktree_path/$provision_file"
      echo "✓ copied $provision_file"
    elif $provision && [[ -e "$worktree_path/$provision_file" ]]; then
      echo "  $provision_file is already there — left as it is"
    fi
  done
fi
# azelf's own files — the shims and the agent files `azelf init` wrote — by
# azelf's own list (scripts/slice-files.ts), not the consumer's. A consumer
# that keeps them untracked (consumer-b, in .git/info/exclude) used to name
# each one in provisionCopy, and that copy of the list was two shims behind
# the day slice-gates.sh was added: ten sessions in one day found no
# ./scripts/slice-gates.sh in their worktree and went looking for the
# package's copy by hand. A tracked file is in the worktree already, so this
# reaches only the untracked case; never over a file that is there.
if [[ ${#SLICE_AZELF_FILES[@]} -gt 0 ]]; then
  for azelf_file in "${SLICE_AZELF_FILES[@]}"; do
    if [[ -f "$repo_root/$azelf_file" && ! -e "$worktree_path/$azelf_file" ]]; then
      mkdir -p "$(dirname "$worktree_path/$azelf_file")"
      cp -p "$repo_root/$azelf_file" "$worktree_path/$azelf_file"
      echo "✓ copied $azelf_file — azelf's own, untracked here"
    fi
  done
fi
# The install step comes through the bridge (SLICE_INSTALL, decided in
# scripts/slice-install.ts: the config's `install`, else the lockfile), not as
# a `bun install` written here. It was written here, and a Python repo with no
# package.json lost every session to it, while an npm repo got a bun.lock it
# did not track. An EMPTY array is "nothing to install", said on purpose, and
# the reason is printed so a worktree with no node_modules is not a mystery.
#
# Under a time limit, and tried twice when the limit is what ended it: an
# install that hangs holds the dispatcher's whole round. slice-install-run.ts
# has the limit, the retry and why it is started in azelf's own directory.
#
# SLICE_INSTALL_UNFROZEN is the way back from bun's frozen form, empty for every
# other step. A session that has changed a package.json and not the lockfile yet
# can be started again only with the plain form, which brings the lockfile up to
# date. Any other lockfile that does not match is not this prep's to rewrite: on
# the base's, a slice that has a worktree goes on with SLICE_INSTALL_UNSAVED, which
# writes none, and a new worktree is not made.
run_install() { # <attempts> <command…>
  local attempts="$1"
  shift
  (cd "$SLICE_AZELF_DIR" && bun scripts/slice-install-run.ts \
    "$worktree_path" "$SLICE_INSTALL_TIMEOUT_MINUTES" "$attempts" "$@")
}
# The same, for the dispatcher with all it prints in the error output, which is
# what is kept of a prep that fails: pnpm reports its errors on stdout.
install_with() { # <command…>
  if $prep_says; then run_install 2 "$@" >&2; else run_install 2 "$@"; fi
}
# The base commit the branch sits on. Asked of both bases at once, which answers
# with the newer one: a worktree is cut from origin's when the local base is
# behind it.
slice_merge_base() {
  local bases=("$SLICE_BASE_BRANCH")
  if git show-ref --verify --quiet "refs/remotes/origin/$SLICE_BASE_BRANCH"; then
    bases+=("origin/$SLICE_BASE_BRANCH")
  fi
  git -C "$worktree_path" merge-base HEAD "${bases[@]}" 2>/dev/null
}
# Whether the slice changed a file this pathspec names, committed or not.
slice_changed() { # <merge-base> <pathspec>
  ! git -C "$worktree_path" diff --quiet "$1" -- "$2" ||
    [[ -n "$(git -C "$worktree_path" ls-files --others --exclude-standard -- "$2")" ]]
}
# Whether the base as a new worktree would be cut from it now has the package.json
# and lockfile files of <commit>. A branch from before can sit on an older base.
base_still_has() { # <commit>
  local tip="refs/heads/$SLICE_BASE_BRANCH" origin="refs/remotes/origin/$SLICE_BASE_BRANCH"
  if git show-ref --verify --quiet "$origin" &&
    { ! git show-ref --verify --quiet "$tip" || git merge-base --is-ancestor "$tip" "$origin"; }; then
    tip="$origin"
  fi
  git diff --quiet "$1" "$tip" -- ':(glob)**/package.json' bun.lock bun.lockb bunfig.toml
}
# Whether the install failed over the lockfile, and not over the network or a
# postinstall: bun exits 1 for all of them. Asked again as a dry run, which
# writes nothing, because the install's own output went straight to the terminal.
lockfile_is_stale() {
  local said
  said="$(run_install 1 "${SLICE_INSTALL[@]}" --dry-run 2>&1)" && return 1
  [[ "$said" == *"lockfile is frozen"* ]]
}
if [[ ${#SLICE_INSTALL[@]} -gt 0 ]]; then
  installed=("${SLICE_INSTALL[@]}")
  install_code=0
  install_with "${installed[@]}" || install_code=$?
  base_is_stale=false
  # Empty from a bridge that predates it.
  lockfile="${SLICE_INSTALL_LOCKFILE:-}"
  if [[ $install_code -eq 1 && -n "$lockfile" ]] &&
    lockfile_is_stale && cut_at="$(slice_merge_base)"; then
    if slice_changed "$cut_at" ':(glob)**/package.json'; then
      if [[ ${#SLICE_INSTALL_UNFROZEN[@]} -gt 0 ]]; then
        installed=("${SLICE_INSTALL_UNFROZEN[@]}")
        echo "  this slice changed package.json and $lockfile does not have it yet — running '${installed[*]}', which updates $lockfile"
        install_code=0
        install_with "${installed[@]}" || install_code=$?
      fi
    elif ! slice_changed "$cut_at" "$lockfile"; then
      if $reused; then
        installed=("${SLICE_INSTALL_UNSAVED[@]}")
        echo "  $lockfile does not match package.json on $SLICE_BASE_BRANCH, and this slice changed neither — running '${installed[*]}', which leaves $lockfile as it is"
        install_code=0
        install_with "${installed[@]}" || install_code=$?
      else
        base_is_stale=true
      fi
    fi
  fi
  if [[ $install_code -ne 0 ]]; then
    echo "error: '${installed[*]}' failed in the new worktree." >&2
    failed_with=1
    if $base_is_stale; then
      # PREP_BASE_STALE in slice-install.ts. The dispatcher says the rest, once.
      if base_still_has "$cut_at"; then failed_with=78; fi
      if ! $dispatched || [[ $failed_with -eq 1 ]]; then
        then_do="start $ticket_ref again"
        if ! $cut_new; then then_do="rebase $branch onto it, and $then_do"; fi
        echo "error: $lockfile does not match package.json on $SLICE_BASE_BRANCH, where this slice was cut: run 'bun install' on $SLICE_BASE_BRANCH, commit $lockfile, then $then_do." >&2
      fi
      # A branch left here would keep the old base: the next start checks it out
      # again, and would fail on the same lockfile after the base is repaired.
      if $cut_new && git worktree remove --force "$worktree_path" && git branch -q -D "$branch"; then
        echo "       removed the new worktree and its branch, so the next start is cut from the repaired $SLICE_BASE_BRANCH." >&2
      fi
    fi
    exit "$failed_with"
  fi
  echo "✓ dependencies installed (${installed[*]})"
else
  echo "  no install step ($SLICE_INSTALL_WHY)"
fi
# The base commit this worktree is installed against, for `catchUp` in
# slice-run.ts: it installs and refreshes for what the base brought since. Kept
# in the worktree's own git dir, which git removes with the worktree.
#
# An existing record stays. A prep runs no refresh step, so over a slice its
# session has rebased, a new one would say that a step ran which did not.
base_record="$(git -C "$worktree_path" rev-parse --git-path azelf-base)"
if [[ "$base_record" != /* ]]; then base_record="$worktree_path/$base_record"; fi
if [[ ! -f "$base_record" ]]; then
  if installed_on=$(slice_merge_base); then
    printf '%s\n' "$installed_on" >"$base_record"
  fi
fi

# ─── Ticket brief ────────────────────────────────────────────────────────
# Fetched out here, before any wrapCommand is entered, and the reason is in the
# header: a wrapper that restricts the network breaks `gh`, so the session could
# not read the issue it was launched for. Written unconditionally (also when
# there is no wrapper at all, where gh
# would work) so a slice always finds its ticket in the same place and the
# instruction to the agent doesn't have to vary by tier.
#
# Never fatal: a slice whose brief failed to write can still be driven by
# pasting the ticket, which is exactly where we were before this existed.
#
# A slice that was sent back has a file saying why its last land was refused:
# what the red gate said, when its first line is slice-run.ts's
# RED_GATES_HEADING, and a spec review's finding otherwise. The brief ends with
# a pointer to it, and so does the start prompt below.
ticket_file="$worktree_path/.slice-ticket.md"
sent_back=""
if [[ -f "$worktree_path/.slice-reviews/last-block.md" ]]; then
  sent_back="review"
  if [[ "$(head -n 1 "$worktree_path/.slice-reviews/last-block.md")" == "# Red gates"* ]]; then
    sent_back="gates"
  fi
fi
# What earlier sessions of this ticket reported, for this one to read. The land
# posts it from the worktree's git dir (slice-report.ts); this is a copy inside
# the worktree, because an agent may have to ask before it reads outside of it.
# Where git does not ignore .slice-reviews/, a file there would make the slice
# dirty, so the copy stays beside the original.
#
# A session that starts here is after the one that wrote .slice-finished or
# .slice-ready-to-land, which are deleted below. Only for a start: after a prep the
# slice can still be marked done as it is, with that report as its own.
if ! $prep_only && ! $provision; then
  bun "$SLICE_AZELF_DIR/scripts/slice-report.ts" keep "$worktree_path" .slice-ready-to-land .slice-finished ||
    echo "warning: couldn't keep the last session's report — the ticket closes without it." >&2
fi
earlier_reports=""
reports_store="$(git -C "$worktree_path" rev-parse --path-format=absolute --git-path azelf-reports)"
if [[ -s "$reports_store" ]]; then
  earlier_reports=".slice-reviews/earlier-reports.md"
  reports_copy="$worktree_path/$earlier_reports"
  if git -C "$worktree_path" check-ignore -q "$earlier_reports"; then
    mkdir -p "$worktree_path/.slice-reviews"
  else
    earlier_reports="$reports_store.md"
    reports_copy="$earlier_reports"
  fi
  if ! bun "$SLICE_AZELF_DIR/scripts/slice-report.ts" earlier "$worktree_path" >"$reports_copy"; then
    echo "warning: couldn't write $earlier_reports, what earlier sessions of $ticket_ref reported." >&2
    earlier_reports=""
  fi
fi
if brief=$(slice_tracker_brief "$ticket" 2>&1); then
  printf '%s\n' "$brief" >"$ticket_file"
  if [[ "$sent_back" == "gates" ]]; then
    printf '\n---\n\n(from azelf, not part of the ticket) The last land of this slice stopped on a red gate. What it said is in .slice-reviews/last-block.md in this worktree.\n' >>"$ticket_file"
  elif [[ "$sent_back" == "review" ]]; then
    printf '\n---\n\n(from azelf, not part of the ticket) The last land of this slice was refused by the spec review. Its finding is in .slice-reviews/last-block.md in this worktree.\n' >>"$ticket_file"
  fi
  if [[ -n "$earlier_reports" ]]; then
    printf '\n---\n\n(from azelf, not part of the ticket) What earlier sessions of this ticket reported is in %s.\n' "$earlier_reports" >>"$ticket_file"
  fi
  echo "✓ wrote .slice-ticket.md — the ticket, readable without gh"
else
  echo "warning: couldn't write .slice-ticket.md; paste the ticket by hand:" >&2
  echo "$brief" >&2
fi

# The parent spec, when the ticket names one under `## Parent`: the ticket says
# what this slice does, the parent says why, and a session cannot fetch either.
# Rewritten on every prep, and removed when the ticket no longer names one, so
# the file never outlives the claim. Never fatal, like the brief.
#
# Only where git ignores the file. The pattern is in the block `azelf init`
# writes to .git/info/exclude, and a checkout that has not re-run init since
# this file existed does not have it: there the file would be an untracked
# change, and a slice with one is not clean and does not land.
parent_file="$worktree_path/.slice-parent.md"
if ! git -C "$worktree_path" check-ignore -q .slice-parent.md; then
  rm -f "$parent_file"
  echo "  (no .slice-parent.md: git does not ignore it here yet — run \`azelf init\` once to get the parent spec in the worktree)"
elif parent_brief=$(slice_tracker_parent "$ticket" 2>/dev/null) && [[ -n "$parent_brief" ]]; then
  printf '%s\n' "$parent_brief" >"$parent_file"
  echo "✓ wrote .slice-parent.md — the spec this ticket hangs under"
else
  rm -f "$parent_file"
fi

# What the ticket names, for the same reason as the parent: a ticket can put
# deciding facts in a comment on another issue (consumer-b's Backend #180), and
# a session cannot fetch that. Rewritten on every prep, removed when there is
# nothing, never fatal, and only where git ignores it. A tracker without `thread`
# gives nothing.
refs_file="$worktree_path/.slice-refs.md"
if ! git -C "$worktree_path" check-ignore -q .slice-refs.md; then
  rm -f "$refs_file"
  echo "  (no .slice-refs.md: git does not ignore it here yet — run \`azelf init\` once to get the tickets this one names in the worktree)"
elif refs_brief=$(slice_tracker_refs "$ticket" 2>/dev/null) && [[ -n "$refs_brief" ]]; then
  printf '%s\n' "$refs_brief" >"$refs_file"
  echo "✓ wrote .slice-refs.md — the tickets and comments this one names"
else
  rm -f "$refs_file"
fi

# ─── Ports ───────────────────────────────────────────────────────────────
# A block of ports per slice, when slice.config.ts has `ports`. Parallel
# sessions told only "take your own ports" took the same ones on consumer-b:
# one tested against another slice's server and got a wrong answer with no
# error. The block is picked here, because the prep is what sees the other
# worktrees, and kept in .slice-ports so a relaunch has the same one.
#
# Taken: a block another worktree of this repo holds, or one with any port in
# it that something is listening on now (a server left over, another repo's
# slice — lsof, when there is one). The slice's own kept block is exempt from
# the listening check: those are most likely its own servers.
#
# Only written where git ignores it, like .slice-parent.md: elsewhere it would
# be an untracked change, and a slice with one does not land. Without the
# file the block still holds for this session; a relaunch picks again.
port_base=""
port_size="${SLICE_PORTS_SIZE:-10}"
if [[ -n "${SLICE_PORTS_FROM:-}" ]]; then
  ports_file="$worktree_path/.slice-ports"
  taken=" "
  while IFS= read -r line; do
    other="${line#worktree }"
    [[ "$line" == "worktree "* && "$other" != "$worktree_path" ]] || continue
    if [[ -f "$other/.slice-ports" ]]; then
      taken+="$(head -n 1 "$other/.slice-ports" | tr -dc '0-9') "
    fi
  done < <(git -C "$repo_root" worktree list --porcelain)
  listening=" "
  if command -v lsof >/dev/null 2>&1; then
    # lsof exits 1 when nothing listens, and under pipefail that would end
    # the prep.
    listening+="$({ lsof -nP -iTCP -sTCP:LISTEN -Fn 2>/dev/null || true; } |
      sed -n 's/^n.*:\([0-9][0-9]*\)$/\1/p' | sort -u | tr '\n' ' ')"
  fi
  kept=""
  if [[ -f "$ports_file" ]]; then
    kept=$(head -n 1 "$ports_file" | tr -dc '0-9')
  fi
  if [[ -n "$kept" && "$taken" != *" $kept "* ]]; then
    port_base="$kept"
  else
    candidate="$SLICE_PORTS_FROM"
    while ((candidate + port_size - 1 <= 65535)); do
      free=true
      if [[ "$taken" == *" $candidate "* ]]; then free=false; fi
      for ((p = candidate; p < candidate + port_size; p++)); do
        if [[ "$listening" == *" $p "* ]]; then free=false; break; fi
      done
      if $free; then port_base="$candidate"; break; fi
      candidate=$((candidate + port_size))
    done
  fi
  if [[ -z "$port_base" ]]; then
    rm -f "$ports_file"
    echo "warning: no free block of $port_size ports from $SLICE_PORTS_FROM up — this session gets none" >&2
  else
    if git -C "$worktree_path" check-ignore -q .slice-ports; then
      printf '%s\n' "$port_base" >"$ports_file"
    else
      echo "  (.slice-ports not kept: git does not ignore it here yet — run \`azelf init\` once so a relaunch keeps the block)"
    fi
    export SLICE_PORT_BASE="$port_base" SLICE_PORT_COUNT="$port_size"
    echo "✓ ports ${port_base}–$((port_base + port_size - 1)) are this slice's (SLICE_PORT_BASE, SLICE_PORT_COUNT)"
  fi
fi

if $provision; then
  echo "✓ provisioned — nothing launched. The dispatcher relaunches it when it has to; by hand: ${AZELF_INVOKED_AS:-$0} $ticket"
  exit 0
fi

# ─── Launch ──────────────────────────────────────────────────────────────
cd "$worktree_path"

# Flags have to survive the trip from the prep run to the launching run, and
# under the Warp launcher they cannot travel as arguments: the tab is opened
# by the autostart hook (scripts/slice-autostart.sh, pasted into the user's
# rc file), which passes the ticket ID and nothing else. So --prep-only parks
# them in the worktree and the launching run picks them back up. Without this
# every flag slice-run.ts passes is silently dropped at the tab boundary —
# which is exactly what happened to the old --sandbox flag, unnoticed only
# because it had been default-off since the finding that killed it.
#
# Only under that launcher, though. The config's launcher declares what its
# launch carries (SLICE_LAUNCHER_STARTS, from the bridge): `marker` means the
# hook starts the session and the flags must be parked; `command` means the
# launch — a tmux window, a pasted line — carries the flags itself, and a
# parked file would be litter that can only ever turn something ON later.
# So a `command` launcher removes any stale file instead of writing one, and
# the read-back below is correct with no file at all.
flags_file="$worktree_path/.slice-flags"

if $prep_only; then
  if [[ "${SLICE_LAUNCHER_STARTS:-command}" == "marker" ]]; then
    # Written as `if` blocks, not `$flag && echo`: under `set -e` a false flag
    # makes the and-list exit 1 and takes the whole script with it.
    : >"$flags_file"
    if $self_land; then echo "--self-land" >>"$flags_file"; fi
    if $named; then echo "--named" >>"$flags_file"; fi
    if ! $autostart; then echo "--no-start" >>"$flags_file"; fi
    if [[ -n "$effort" ]]; then echo "--effort $effort" >>"$flags_file"; fi
  else
    rm -f "$flags_file"
  fi
  if $dispatched; then
    echo "✓ prepped — worktree ready at $worktree_path"
    exit 0
  fi
  echo "✓ prepped, not launched — worktree ready at $worktree_path"
  echo "  launch it with: ${AZELF_INVOKED_AS:-$0} $ticket"
  exit 0
fi

# Read them back, but only ever to turn something ON: an explicit flag on this
# invocation must not be undone by a stale parked file.
if [[ -f "$flags_file" ]]; then
  while IFS= read -r parked; do
    case "$parked" in
      --self-land) self_land=true ;;
      --no-start) autostart=false ;;
      "--effort "*) if [[ -z "$effort" ]]; then effort="${parked#--effort }"; fi ;;
    esac
  done <"$flags_file"
fi

if [[ -f "$ticket_file" && -f "$parent_file" ]]; then
  echo "   your ticket is in .slice-ticket.md, and the spec it hangs under in .slice-parent.md — read the ticket first."
elif [[ -f "$ticket_file" ]]; then
  echo "   your ticket is in .slice-ticket.md — read it first."
fi

# A liveness marker, so `slice-run.ts --auto` can tell "this session is still
# open" from "this session finished". Without it, --auto would eventually land
# a branch and delete the worktree out from under someone still working in it.
#
# This is why the launch below is no longer `exec`: exec REPLACES this shell,
# and a replaced shell runs no trap, so the marker would never be cleared. The
# cost is one lingering bash frame per session; the gain is that the dangerous
# failure mode of --auto cannot happen.
#
# TWO THINGS CLEAR IT, AND THE TRAP IS THE WEAKER ONE
# ---------------------------------------------------
# The trap only fires when `launch` RETURNS, and an agent that finishes its
# work without leaving its REPL never lets it. That is not a corner case: it
# is what happened on every slice of one three-slice --auto wave. All three
# ran slice-done.sh, all three were landed, all three worktrees were removed —
# and an hour later all three shells were still sitting here with a deleted
# working directory, because the REPL was still open, so `launch` had not
# returned, so no trap, no `exit 86`, no closed tab.
#
# The marker did not protect anything during that, either. It is listed in
# .git/info/exclude, so `git worktree remove` sees an IGNORED file and removes
# the worktree happily, and nothing on the landing path read it.
#
# So slice-done.sh now clears this file itself: declaring the slice done ends
# the session's claim on the worktree whether or not the REPL lingers. The
# trap stays for the sessions that never declare done — the ones you exit by
# hand.
#
# The file holds this shell's PID rather than being empty, so slice-done.sh
# can carry it into .slice-ready-to-land and slice-land.sh can say WHICH
# process is about to have its working directory deleted. An empty marker
# left "close that tab" as advice nobody could act on without `ps`.
#
# A hard-killed tab (SIGKILL, force-quitting Warp), a crash or a restart skips
# the trap and strands the marker. slice-run.ts notices: the pid in it is no
# longer a slice-session.sh for this ticket, so it deletes the marker, leaves
# .slice-interrupted in its place, and relaunches the slice. That check is
# also why this shell must keep running for as long as the session does.
#
# The trap removes the marker only if it is still this shell's. A marker belongs
# to the pid on its first line: on consumer-b's Frontend #136 a first session
# said done and kept its tab, a second started and wrote its pid, and closing the
# old tab deleted that marker. The next round saw no session on an uncommitted
# tree and opened a third, two agents on the same files.
#
# The marker is set by the claim near the top ("Claim the
# slice"), before the ticket checks: this run has held the slice since then.

# Written by a run for the session it found open here (noteRunMode). This session
# has its own prompt from the run that started it.
rm -f "$worktree_path/.slice-run-mode"

# Said by the last session here when its turn was over (slice-finished.sh),
# and read by the dispatcher as "waiting for you". A session is starting now,
# so the slice is running again. Its report was kept above, before the brief.
rm -f "$worktree_path/.slice-finished"

# The opening instruction, so a slice starts working when its tab opens
# instead of waiting to be told the same thing eight times. --no-start gives
# you the bare prompt back.
#
# The text lives in slice.config.ts as startPrompt (with the reasoning about
# how it is phrased), because it names a skill — /mattpocock-skills:implement —
# that another project need not have installed. The self-land clause below is
# tool mechanics rather than project preference, so it stays here.
start_prompt="${SLICE_START_PROMPT//\{n\}/$ticket}"

# The parent spec, said in the prompt and not only by the file. `{parent}` in
# startPrompt is where the sentence goes, and it goes there only when the file
# exists. A prompt without the placeholder is written for the usual case —
# consumer-b's said "read the parent spec" — and a session given that in a
# worktree with no .slice-parent.md went looking for the spec and stopped. So
# that prompt is told the no-spec case in so many words; with a parent it says
# nothing more, because it already says what it wants to. Before the relaunch
# and self-land sentences: those are about this session, this is about the
# ticket.
#
# The sentence is the config's startPromptParent when it has one, so a
# consumer can say it in its own words and language; consumer-b wrote its
# German one into startPrompt itself, and a ticket without a parent was told
# both to read the file and that there was none. Empty from a bridge that
# predates the key, or when it is left out: then it is azelf's sentence.
if [[ -f "$worktree_path/.slice-parent.md" ]]; then
  parent_sentence="${SLICE_START_PROMPT_PARENT:-The spec this ticket hangs under is in .slice-parent.md in this worktree — read the ticket first; where the two disagree, the parent decides.}"
  parent_sentence="${parent_sentence//\{n\}/$ticket}"
else
  parent_sentence=""
fi
if [[ "$SLICE_START_PROMPT" == *"{parent}"* ]]; then
  if [[ -n "$parent_sentence" ]]; then
    start_prompt="${start_prompt//\{parent\}/$parent_sentence}"
  else
    # The placeholder and the space before it, so no double space is left.
    start_prompt="${start_prompt// \{parent\}/}"
    start_prompt="${start_prompt//\{parent\}/}"
  fi
elif [[ -z "$parent_sentence" ]]; then
  start_prompt="$start_prompt This ticket hangs under no spec: there is no .slice-parent.md in this worktree, and nothing takes precedence over .slice-ticket.md."
fi

# Only when the file is there, which is what .slice-parent.md taught: a prompt
# that names a file a worktree lacks sends a session looking for it.
if [[ -f "$worktree_path/.slice-refs.md" ]]; then
  start_prompt="$start_prompt The tickets and comments this ticket names are in .slice-refs.md in this worktree: read what the ticket points you to. A requirement only they state is not yours."
fi

# A worktree with commits of its own, or uncommitted changes, is a relaunch:
# a crash, a restart, a session that exited on a refused DB-lock claim. The
# start prompt alone reads as "begin the ticket", and an agent told that in a
# half-built worktree can start it again from nothing.
#
# Counted against origin's base as well as the local one: a new worktree is
# cut from origin, and a local base that is behind it would make origin's
# commits look like this slice's own.
bases=("$SLICE_BASE_BRANCH")
if git show-ref --verify --quiet "refs/remotes/origin/$SLICE_BASE_BRANCH"; then
  bases+=("origin/$SLICE_BASE_BRANCH")
fi
own_commits() { git rev-list --count HEAD --not "${bases[@]}" 2>/dev/null; }
ahead=$(own_commits) || ahead=0
if [[ "$ahead" != "0" || -n "$(git status --porcelain 2>/dev/null)" ]]; then
  start_prompt="$start_prompt This worktree already has work from an earlier session of this ticket that ended before it finished — see \`git log $SLICE_BASE_BRANCH..HEAD\` and \`git status\`. Continue from it; don't start over."
fi

# The sessions before this one that left without finishing: see `count_unfinished`.
# A commit somebody made since the last of them ends the row.
#
# Asked with --cherry-pick, so that own commits which were only rebased are not new
# ones. A head git no longer has answers nothing, and is taken for a new commit:
# the count then starts again, which costs one more session.
new_commit_since() { # <head>
  local n
  n=$(git rev-list --count --right-only --cherry-pick "$1...HEAD" --not "${bases[@]}" 2>/dev/null) || return 0
  [[ "$n" != "0" ]]
}
head_before=$(git rev-parse HEAD)
unfinished_record="$(git rev-parse --path-format=absolute --git-path azelf-unfinished)"
crash_record="$(git rev-parse --path-format=absolute --git-path azelf-crashes)"
if [[ -s "$unfinished_record" ]]; then
  if new_commit_since "$(sed -n 2p "$unfinished_record")"; then
    rm -f "$unfinished_record"
  else
    start_prompt="$start_prompt The last session of this ticket left without finishing: it did not mark the slice done, made no new commit and handed nothing over. Do not repeat its attempt: find out first what stopped it, a red gate most likely, and try another way."
  fi
fi

# Sent back after a spec review's BLOCK (`azelf relaunch`, or an edited ticket
# under --auto). The file is what the review said, and the prompt names it
# because the skill may be an older copy. "If nothing is left" because the fix may
# have been the ticket's: a session that finds the code right should finish.
#
# Or sent back for red gates, by hand or by a run whose rebase turned them red.
# "If they are green as they are" because a gate can be flaky, or the base fixed.
if [[ "$sent_back" == "gates" ]]; then
  start_prompt="$start_prompt The last land of this slice stopped on a red gate. What the gate said, and what the rebase brought in, is in .slice-reviews/last-block.md in this worktree. Fix it here, keeping what other slices landed, and run the gates; if they are green as they are, say so and finish."
elif [[ "$sent_back" == "review" ]]; then
  start_prompt="$start_prompt The last land of this slice was refused by the spec review. Its finding is in .slice-reviews/last-block.md in this worktree, and .slice-ticket.md is the ticket as it reads now. Fix what the finding names that the ticket still asks for; if nothing is left, say so and finish."
fi

if [[ -n "$earlier_reports" ]]; then
  start_prompt="$start_prompt What earlier sessions of this ticket reported is in $earlier_reports: read it. The land puts those reports on the ticket together with yours, so say in yours what you did and what has changed since, and don't repeat them."
fi

# The slice's ports, in the prompt as well as the environment: the prompt is
# what a session reads, and "never pkill -f" is the half the environment
# cannot say. On consumer-b a `pkill -f scripts/mock/mock_api.mjs` killed a
# parallel slice's mock, twice.
if [[ -n "$port_base" ]]; then
  start_prompt="$start_prompt Ports ${port_base}–$((port_base + port_size - 1)) are this slice's alone (\$SLICE_PORT_BASE and \$SLICE_PORT_COUNT in your environment): start every server you need on one of them, and stop only processes you started, by their PID — never pkill -f, which reaches other slices' servers."
fi

# Under --self-land the slice closes itself out. Both halves matter: the marker
# is what the dispatcher lands on, and the exit is what clears .slice-live so
# the slot frees. Told to stop rather than mark done if the gates are red,
# because a stranded worktree is cheap and a bad land is not.
#
# Without it the session is told not to, in so many words. A land pushes the
# base branch, and an agent that finishes its work reaches for slice-done.sh
# unless something says a human does that. The slice skill says it too, but
# that is a file the consumer may have edited, so the prompt does not rely on it.
#
# The hand-over is in the self-land half because nobody reads this tab: a
# slice stuck on a person used to end its turn and sit there, and the run
# waited on it in silence. The command is in the prompt itself for the reason
# above: the skill may be an edited copy, or one from before `azelf init` last
# ran. The skill has the rest.
if $self_land; then
  start_prompt="$start_prompt When it is finished and the gates are green, run ./scripts/slice-done.sh and then exit — nobody is watching this tab. If the gates will not go green, leave the worktree as it is, do NOT run slice-done.sh, and exit. If only a person can get you further (a sign-in, a prompt nobody will answer in this tab, a device, a secret, a decision the ticket reserves for a person), do what the slice skill's \"If only a person can get you further\" says: commit what you have, run ./scripts/slice-done.sh --hand-over \"<what the person has to do or decide, and where your work is>\", and end your turn."
else
  start_prompt="$start_prompt When it is finished and the gates are green, write your report with ./scripts/slice-finished.sh (the slice skill says how) and stop. Do NOT run ./scripts/slice-done.sh: a human releases this slice."
fi

# The configured agent's argv prefix, from slice.config.ts through the bridge.
# Defaulted here as well as in the loader so that a shell sourced against an
# older config — or a bridge that has not been regenerated — starts a session
# instead of failing with an unbound variable under `set -u`.
if [[ ${#SLICE_AGENT_SESSION_CMD[@]} -eq 0 ]]; then
  echo "error: slice.config.ts's agent has an empty sessionCommand." >&2
  exit 1
fi

# The level's flags, which the agent names (slice_effort_flags, from the bridge).
# Without `effort` in the config there are none, whatever was asked for: a run
# that started before it was taken out still passes a level.
#
# Nobody passed one when a person starts the session by hand: then it is the one
# kept with the worktree, or what the ticket's label says. A tracker that cannot
# answer costs the label, not the session.
#
# The start time is for the record (slice-effort.ts): the first session's, so it
# is written once, in the worktree's git dir like azelf-base above.
SLICE_EFFORT_FLAGS=()
if [[ -n "${SLICE_EFFORT_DEFAULT:-}" ]]; then
  if [[ -z "$effort" ]]; then
    effort=$(bun "$SLICE_AZELF_DIR/scripts/slice-config.ts" --tracker effort "$ticket") || effort=""
  fi
  if ! slice_effort_flags "${effort:=$SLICE_EFFORT_DEFAULT}"; then
    effort="$SLICE_EFFORT_DEFAULT"
    slice_effort_flags "$effort"
  fi
  echo "   effort: $effort"
  first_start="$(git rev-parse --path-format=absolute --git-path azelf-first-start)"
  if [[ ! -s "$first_start" ]]; then date +%s >"$first_start" || true; fi
fi

launch() {
  if $autostart; then "$@" "$start_prompt"; else "$@"; fi
}

# `<wrap…> <agent…> "<prompt>"`. wrapCommand is empty by default, in which case
# this is exactly the agent's own command — the array expansion below collapses
# to nothing, which is why it is written as one launch path and not two.
#
# `"${arr[@]}"` on an EMPTY array is an unbound-variable error under `set -u` on
# bash 3.2, which macOS still ships. Both arrays are therefore expanded through
# the `${arr[@]+"${arr[@]}"}` form rather than guarded with an `if`.
if [[ ${#SLICE_WRAP_COMMAND[@]} -gt 0 ]]; then
  echo "── launching via wrapCommand: ${SLICE_WRAP_COMMAND[*]} ─────────────"
  echo "   note: a wrapper that restricts the network is liable to break 'gh'."
  echo "   Your ticket is already in .slice-ticket.md, so the session does not need it."
else
  echo "── launching $SLICE_AGENT_NAME ─────────────────────────────────────"
fi
# ─── Naming the tab ───────────────────────────────────────────────────────
#
# Every slice tab used to read "Claude Code", which is what the agent calls
# the terminal, so a wave of five was five identical tabs. OSC 2 sets the
# title — Warp, iTerm, Terminal.app and tmux (as the pane title) all read it.
# The text is slice.config.ts's `tabTitle`: by default `#42 <title> · #17
# <spec, shortened>`, the parent being the spec this slice hangs under, and
# the ticket first because a tab cuts the rest off. Empty means the
# consumer turned it off, and a tracker that cannot answer costs the tab its
# name and nothing else — never fatal.
#
# Claude Code retitles the tab itself as it works, over whatever was printed
# here; CLAUDE_CODE_DISABLE_TERMINAL_TITLE is its switch for not doing that.
# Other agents ignore the variable. The escapes are stripped from the title
# on the TypeScript side, since it is tracker text headed for the terminal.
tab_title=$(slice_tracker_tab_title "$ticket" 2>/dev/null) || tab_title=""
if [[ -n "$tab_title" ]]; then
  printf '\033]2;%s\007' "$tab_title"
  export CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1
fi

# Nothing of this script is left that could end the start.
#
# Three markers from before this session go here and not earlier. While either of
# the last two is there, the dispatcher does not take a slice with commits and no
# session for a finished one. Deleted before a start that then failed, they left
# half a ticket that --auto would have landed.
#
# .slice-ready-to-land: the last session was done, its land parked, and a person has
# started this one. Left there, the first commit of this session would try that land
# again, and the land would remove the worktree under it. A start that fails before
# this leaves the slice done, as it was.
#
# .slice-lock-wait: a session exited on a refused DB-lock claim, which parks the
# ticket in the dispatcher while the lock is held. Whether this one still waits is
# for its next `db-lock.sh claim` to say.
#
# .slice-interrupted: written by the prep, by a session whose agent did not end with
# 0, and by the dispatcher when a session died without clearing .slice-live. This is
# the session that picks the work up.
rm -f "$worktree_path/.slice-ready-to-land" "$worktree_path/.slice-lock-wait" \
  "$worktree_path/.slice-interrupted"

agent_cmd=(${SLICE_WRAP_COMMAND[@]+"${SLICE_WRAP_COMMAND[@]}"}
  "${SLICE_AGENT_SESSION_CMD[@]}"
  ${SLICE_EFFORT_FLAGS[@]+"${SLICE_EFFORT_FLAGS[@]}"})

# An agent gets the terminal itself for its error output, since it may draw there
# or ask whether it is one. The copy goes on only where that takes nothing away:
# there is no terminal, or no command to give it to, and what comes is bash's own
# "command not found".
if [[ -n "$said_dir" && -t 8 ]] && type -P "${agent_cmd[0]}" >/dev/null; then
  errors_back
  rm -rf "$said_dir"
  said_dir=""
elif [[ -n "$said_dir" ]]; then
  # What this script said until here is not the agent's error.
  : >"$said_dir/said"
fi
opened_at=$(date +%s)
up_at=$((opened_at + UP_AFTER))
record_start "open $up_at"
agent_open=true

agent_status=0
unfinished=true
launch "${agent_cmd[@]}" || agent_status=$?
if [[ $agent_status -eq 0 ]]; then unfinished=false; fi

# ─── Did it come up? ────────────────────────────────────────────────────
#
# Not when it ended with an error before $up_at. The dispatcher would start the
# slice again and again for that, so it counts such a start and says why
# (noteStarts in slice-run.ts). It is a rule about time because an exit code does
# not tell a flag the agent does not know from a crash in the middle of its work.
#
# Whether the slice is finished is another question: `mark_unfinished` answers it for
# every end but 0, one that came up included.
#
# These did come up, however soon they ended:
#  - one that ended with 0, or that a signal ended: a person, a land, the
#    dispatcher, a closed tab. `kill -l` knows which codes over 128 are signals.
#  - one that no longer has the slice. It is marked done, landed, or taken by a new
#    session: .slice-live is gone or names another.
#  - one that got as far as saying something: that it waits for the DB lock, that
#    its turn is over, that it is handed over or relaunched (.slice-interrupted,
#    which was deleted right before the launch).
came_up() {
  [[ $agent_status -ne 0 ]] || return 0
  if [[ $agent_status -gt 128 ]] && kill -l "$agent_status" >/dev/null 2>&1; then return 0; fi
  [[ $(date +%s) -lt $up_at ]] || return 0
  [[ "$(head -n 1 "$live_marker" 2>/dev/null | tr -d '[:space:]' || true)" == "$$" ]] || return 0
  [[ -e "$worktree_path/.slice-lock-wait" || -e "$worktree_path/.slice-finished" ||
    -e "$worktree_path/.slice-interrupted" ]]
}

# ─── Did it get any further? ─────────────────────────────────────────────
#
# Under --self-land a session whose gates stay red is told to leave the worktree as
# it is and exit. The dispatcher started the slice again, the new session met the
# same gates, and so on until morning: one full session after another on one ticket,
# with nothing else in its slot. So the sessions that ended by themselves and
# brought the slice no further are counted, and the dispatcher parks it on the
# count (`noteUnfinished` in slice-run.ts). A new commit ends the row.
#
# Only an agent that ended with 0. A crash has its own count (`count_crash`), and
# there are rules for the ends azelf causes or knows the reason of: a wait for the DB lock, a
# hand-over and a relaunch, which leave their marks, and a session that no longer has
# the slice. One that is marked done got further, and so did one that left commits
# and a clean tree, which --auto lands.
ended_by_itself() {
  local live=""
  if [[ -f "$live_marker" ]]; then read -r live 2>/dev/null <"$live_marker" || true; fi
  [[ "$live" == "$$" && ! -e "$worktree_path/.slice-lock-wait" &&
    ! -e "$worktree_path/.slice-interrupted" ]]
}
count_unfinished() {
  local count=0
  if [[ -e "$worktree_path/.slice-ready-to-land" ]]; then
    rm -f "$unfinished_record" "$crash_record"
    return 0
  fi
  ended_by_itself || return 0
  if new_commit_since "$head_before" ||
    [[ "$(own_commits)" != "0" && -z "$(git status --porcelain 2>/dev/null)" ]]; then
    rm -f "$unfinished_record" "$crash_record"
    return 0
  fi
  if [[ -f "$unfinished_record" ]]; then read -r count <"$unfinished_record" || true; fi
  printf '%s\n%s\n' "$((count + 1))" "$(git rev-parse HEAD)" >"$unfinished_record"
}

# ─── Did it crash again? ─────────────────────────────────────────────────
#
# An agent that crashes each time after it came up was started again without end:
# `mark_unfinished` sends the slice back to a session, `came_up` says that the start
# was good, and `count_unfinished` is not about it. So these are counted as well, and
# apart from those (`noteCrashes` and `noteUnfinished` in slice-run.ts).
#
# In a row means with no new commit since the one before. A crash after a new commit
# is the first of a new row, so a slice that gets further each time is never parked.
#
# An end by SIGHUP or SIGTERM is no crash: a closed tab, a restart of the Mac, or
# azelf, which leaves its marks too. Most of those end this script as well, and then
# nothing is counted.
#
# The record: the count, the commit, the exit code, how many seconds the agent was
# open, and when it ended. slice-unfinished.ts reads it.
count_crash() {
  local count=0 now
  if [[ -e "$worktree_path/.slice-ready-to-land" ]]; then
    rm -f "$unfinished_record" "$crash_record"
    return 0
  fi
  case $agent_status in 129 | 143) return 0 ;; esac
  ended_by_itself || return 0
  if [[ -s "$crash_record" ]] && ! new_commit_since "$(sed -n 2p "$crash_record")"; then
    read -r count <"$crash_record" || true
  fi
  now=$(date +%s)
  printf '%s\n' "$((count + 1))" "$(git rev-parse HEAD)" "$agent_status" \
    "$((now - opened_at))" "$now" >"$crash_record"
}

# The end of what stands in this tmux pane since the launch. The agent had the
# terminal, so its error is only there, and the window closes when this script
# ends. TMUX_PANE can be inherited by a terminal that is not that pane.
pane_said() {
  [[ -n "${TMUX_PANE:-}" ]] || return 0
  [[ "$(tmux display-message -p -t "$TMUX_PANE" '#{pane_tty}' 2>/dev/null)" == "$(tty)" ]] || return 0
  tmux capture-pane -p -t "$TMUX_PANE" 2>/dev/null |
    awk '/^── launching /{ s = ""; next } NF { s = s $0 "\n" } END { printf "%s", s }' |
    tail -n 15
}

if came_up; then
  record_start open "$agent_status"
  # While .slice-live is there: a round that no longer sees it reads the counts.
  if $self_land; then
    if [[ $agent_status -eq 0 ]]; then count_unfinished || true; else count_crash || true; fi
  fi
else
  agent_open=false
  failed_by="agent"
  if [[ -z "$said_dir" ]]; then said="$(pane_said || true)"; fi
  exit "$agent_status"
fi

# ─── Closing the tab ────────────────────────────────────────────────────
#
# Exit 86 means "this session is over and nothing in this tab is left to read —
# close it". The autostart hook (scripts/slice-autostart.sh, v3 and later) exits
# the shell on it, which is what makes Warp close the tab; under tmux the pane's
# command has ended anyway; under `manual` you get 86 at your own prompt and the
# line above says why.
#
# WHICH ENDINGS CLOSE THE TAB, AND IN WHICH MODE.
#
#  - The worktree was LANDED AND REMOVED, in every mode. A finished Claude
#    session commonly sits at its REPL and never exits at all, so the
#    dispatcher lands with `slice-land.sh --end-session`, which removes this
#    worktree and THEN ends the agent — only an agent that declared done. That
#    agent exits on a signal, not 0, but the directory is gone, and only a land
#    that has already pushed (or a person) removes it. Without --auto the
#    declaration was the person running slice-done.sh in this tab, so the
#    report has been read; after the land the tab sits in a directory that no
#    longer exists, with nothing in it to come back to. A crash leaves the
#    directory in place, so a crash still keeps its tab.
#  - The agent exited CLEANLY, under `--self-land` only. That flag is set only
#    under `--auto`, where this script tells the agent "nobody is watching this
#    tab". WITHOUT it a person who quits the agent wants the shell: the report
#    is on screen and slice-done.sh may not have run yet.
#  - The lock wait and the relaunch below, `--self-land` only: both end an agent
#    so that a NEW session can take the slice, which happens only under --auto.
#
# A crashed agent — no API key, a wrapper that blocked the network, an
# interrupted run — is the one case where the tab holds the only copy of what
# went wrong, and a tab that vanishes on failure turns a legible error into a
# slice that silently never started. No condition here closes it.
#
# The shell a session returned to before its land is past reaching from here:
# this script has exited. Hook v5 watches for that under zsh (see
# slice-autostart.sh).
#
# Why a status and not a marker file: the dispatcher deletes this worktree
# seconds after it lands the branch, so anything written here is racing that
# cleanup. A status is handed to the caller synchronously and cannot be lost.
#
# Why 86 in particular: clear of 0/1/2 (what agents actually return), clear of
# the 64-78 sysexits range this script already uses for its usage error, and
# clear of 128+, which is a signal.
if $self_land && [[ $agent_status -eq 0 ]]; then
  echo "── session over — closing this tab ────────────────────"
  exit 86
fi
if [[ ! -d "$worktree_path" ]]; then
  echo "── worktree was landed and removed — closing this tab ─"
  exit 86
fi
# The third way a self-landing session is over: it was refused the DB lock and
# the dispatcher, once the lock freed, ended its agent to start it again. That
# agent exits on a signal too, and kept as a crash, every lock wait would leave
# a dead tab behind the session that replaced it.
if $self_land && [[ -f "$worktree_path/.slice-lock-wait" ]]; then
  echo "── waiting on the DB lock — closing this tab; the dispatcher starts it again when the lock is free ─"
  exit 86
fi
# The fourth: another session has taken this slice. `azelf relaunch` says so in
# .slice-interrupted before it ends this agent, and the new session's marker says
# so once it has started and deleted that. Kept as a crash, every relaunch would
# leave a dead tab behind the session that replaced it.
if $self_land; then
  replaced_by="$(head -n 1 "$worktree_path/.slice-live" 2>/dev/null | tr -d '[:space:]' || true)"
  if [[ "$(head -n 1 "$worktree_path/.slice-interrupted" 2>/dev/null || true)" == "relaunch" ]] ||
    [[ -n "$replaced_by" && "$replaced_by" != "$$" ]]; then
    echo "── replaced by a new session of this slice — closing this tab ─"
    exit 86
  fi
fi
exit $agent_status
