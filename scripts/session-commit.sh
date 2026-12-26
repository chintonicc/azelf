#!/usr/bin/env bash
#
# Commit safely when several sessions share this working tree.
#
#   ./scripts/session-commit.sh -m "message" path/one.ts path/two.tsx
#   ./scripts/session-commit.sh -m "message" --push -y path/one.ts
#   ./scripts/session-commit.sh -F message.txt -y path/one.ts
#   ./scripts/session-commit.sh --push          # push what is already committed
#   ./scripts/session-commit.sh --amend -y path/docs.md   # into the last commit
#   ./scripts/session-commit.sh --amend -y -m "better message"
#
# WHY THIS EXISTS
# ---------------
# CLAUDE.md already bans `git add -A` / `git add .` because several sessions
# share this tree and bulk-staging sweeps up another session's in-progress
# work — that happened for real (see memory: project_shared_tree_commit_race).
# The rail only works if every session remembers it every time. This script
# makes the unsafe path unavailable instead of relying on memory: it refuses
# to run with zero named paths, shows exactly what's about to be staged, and
# serializes commits across sessions with a lock so two commits never
# interleave. `--push` extends the same fix to pushing: fetch and check the
# push would fast-forward before sending it, per the same memory's "diff
# against parent before pushing."
#
# `--push` with no message and no paths pushes what is already committed, with
# the same lock, fetch and fast-forward check. "Commit now, push once someone
# has looked" is the usual order in a main session, and without this it ended
# in a bare `git push` that skipped all three.
#
# `--amend` folds named paths into the last commit, or rewrites its message,
# and only in a slice worktree, on a commit nobody else has. consumer-b's rule
# is behaviour and docs in one commit, and without it the docs written after
# the code went in as a second commit, and a wrong message stayed wrong
# (Backend #233). In the shared main checkout another session may have
# committed between yours and the amend, and `--amend` would rewrite theirs.
#
# This does not replace judgement about which files belong to your task —
# it just makes it impossible to stage more than you named.

set -euo pipefail

LOCK_STALE_SECONDS=120
LOCK_WAIT_SECONDS=30

message=""
message_file=""
paths=()
auto_yes=false
do_push=false
do_amend=false

usage() {
  echo "usage: ${AZELF_INVOKED_AS:-$0} (-m <message> | -F <file>) [--push] [-y] <path> [<path> ...]" >&2
  echo "       ${AZELF_INVOKED_AS:-$0} --push [-y]" >&2
  echo "       ${AZELF_INVOKED_AS:-$0} --amend (-m <message> | -F <file>) [-y] [<path> ...]" >&2
  echo "       ${AZELF_INVOKED_AS:-$0} --amend [-y] <path> [<path> ...]" >&2
  echo "       every path must be named explicitly — no ., no -A" >&2
  echo "       -F - reads the message from stdin, and needs -y" >&2
  echo "       --push alone pushes the commits that already exist" >&2
  echo "       --amend changes the last commit, in a slice worktree, before it is handed in" >&2
  exit 64
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -m|--message) [[ $# -ge 2 ]] || usage; message="$2"; shift 2 ;;
    -F|--file) [[ $# -ge 2 ]] || usage; message_file="$2"; shift 2 ;;
    -y|--yes) auto_yes=true; shift ;;
    --push) do_push=true; shift ;;
    --amend) do_amend=true; shift ;;
    -h|--help) usage ;;
    --) shift; paths+=("$@"); break ;;
    -*) echo "unknown option: $1" >&2; usage ;;
    *) paths+=("$1"); shift ;;
  esac
done

if [[ -n "$message" && -n "$message_file" ]]; then
  echo "error: -m and -F are two messages — pass one." >&2
  usage
fi

if $do_amend && $do_push; then
  echo "error: --amend and --push together — an amended commit is one nobody has; push it later." >&2
  usage
fi

# `--push` and nothing else: no commit is made, the existing ones are pushed.
push_only=false
if $do_push && [[ -z "$message" && -z "$message_file" && ${#paths[@]} -eq 0 ]]; then
  push_only=true
fi

# `--amend` with a message needs no paths (it rewrites the message), and with
# paths needs no message (it keeps the old one). With neither it has nothing
# to do.
has_message=false
[[ -n "$message" || -n "$message_file" ]] && has_message=true
if $do_amend; then
  if ! $has_message && [[ ${#paths[@]} -eq 0 ]]; then
    echo "error: --amend needs paths to add to the last commit, or -m/-F for its new message." >&2
    usage
  fi
elif ! $push_only; then
  $has_message || {
    echo "error: -m/--message or -F/--file is required" >&2
    usage
  }

  if [[ ${#paths[@]} -eq 0 ]]; then
    echo "error: no paths given — this script never stages everything." >&2
    echo "       pass the exact files/dirs this task touched." >&2
    exit 1
  fi
fi

# `${paths[@]+…}`: macOS's bash 3.2 calls an empty array unbound under `set -u`.
for p in ${paths[@]+"${paths[@]}"}; do
  case "$p" in
    "."|".."|"-A"|"--all"|"*")
      echo "error: '$p' looks like a bulk-stage, not a named path. Refusing." >&2
      exit 1
      ;;
  esac
done

# The message file, checked and read here: before the lock, before anything is
# staged, and before the `cd` to the repo root below changes what a relative
# path means. Stdin cannot carry the message and answer the prompt as well.
if [[ "$message_file" == "-" ]]; then
  if ! $auto_yes; then
    echo "error: -F - reads the message from stdin, so it cannot ask — pass -y." >&2
    echo "       Nothing was staged." >&2
    exit 1
  fi
  message="$(cat)"
  message_file=""
  [[ -n "$message" ]] || { echo "error: the message on stdin is empty. Nothing was staged." >&2; exit 1; }
elif [[ -n "$message_file" ]]; then
  if [[ ! -f "$message_file" ]]; then
    echo "error: no such message file: $message_file" >&2
    echo "       Nothing was staged." >&2
    exit 1
  fi
  message_file="$(cd "$(dirname "$message_file")" && pwd -P)/$(basename "$message_file")"
fi

# Refused here, before the lock and before anything is staged. It used to be
# checked just before the commit, so a run with no terminal staged its paths,
# was refused, and left them staged for the retry to trip over. A slice
# session never has a terminal, which is why the slice skill shows -y.
if ! $auto_yes && [[ ! -t 0 ]]; then
  echo "error: non-interactive and -y not passed — refusing to guess. Pass -y to confirm." >&2
  echo "       Nothing was staged." >&2
  exit 1
fi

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
# git answers it instead, from the working directory — and `--show-toplevel`,
# NOT `--git-common-dir`. This script operates on the checkout you are STANDING
# IN, and inside a slice worktree those two are different directories.
#
# THAT DISTINCTION IS A BUG THIS LINE ONCE HAD, and it failed silently in the
# worst way: every path was valid, just somebody else's. `--git-common-dir`
# resolves a linked worktree to the MAIN checkout, which is correct for
# slice-land.sh (it fast-forwards the base branch there), for slice-session.sh
# (it manages worktrees from there) and for the TypeScript loader's findRepoRoot
# (it must recognise a worktree of a repo it already has). It is wrong for the
# two scripts a SLICE AGENT runs inside its own worktree — this one and
# session-commit.sh. consumer-a's ticket #21 hit it on 2026-09-08:
# session-commit.sh died with "pathspec did not match", and format.sh quietly
# reformatted the main checkout's copies of the slice's files while the slice's
# own copies stayed unformatted and its format gate never ran. slice-done.sh had
# used --show-toplevel all along and was right.
#
# The commit LOCK below is the one place this script does reach for the common
# dir — see the note there for why the two scopes differ.
#
# -P to match git's own canonicalized worktree paths, which
# `git worktree list --porcelain` always prints resolved.
_slice_root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -z "$_slice_root" ]]; then
  echo "error: not inside a git repository — run this from a checkout." >&2
  exit 1
fi
cd "$(cd "$_slice_root" && pwd -P)"

# Loaded here rather than at the DB-lock block below, because that block TESTS
# ${#SLICE_EXCLUSIVE_LOCK_PATHS[@]} to decide whether to run at all — and under
# `set -u` reading the length of an array that hasn't been declared yet is an
# unbound-variable error, not zero.
source "scripts/slice-config.sh"

# ─── Amend guards ───────────────────────────────────────────────────────
# Before the lock and before anything is staged, like every refusal above.
# Each one is a commit someone else may already have: the dispatcher gating
# the SHA a slice handed in, a push, the base branch, a merge from it.
refuse_amend() {
  echo "error: --amend refused — $1" >&2
  echo "       Nothing was staged. Make a new commit instead." >&2
  exit 1
}
if $do_amend; then
  [[ -f .slice-ticket.md ]] ||
    refuse_amend "this is not a slice worktree (no .slice-ticket.md). In a shared checkout the last commit may be another session's."
  for marker in .slice-ready-to-land .slice-finished; do
    [[ ! -e "$marker" ]] ||
      refuse_amend "this slice has handed itself in ($marker), and the dispatcher may be gating that very commit."
  done
  [[ "$(git rev-list --parents -n 1 HEAD | wc -w | tr -d ' ')" -le 2 ]] ||
    refuse_amend "the last commit is a merge."
  ! git merge-base --is-ancestor HEAD "$SLICE_BASE_BRANCH" 2>/dev/null ||
    refuse_amend "the last commit is on $SLICE_BASE_BRANCH, not this slice's own."
  on_remote=$(git branch -r --contains HEAD 2>/dev/null | sed 's/^ *//' | head -3 | tr '\n' ' ')
  [[ -z "$on_remote" ]] ||
    refuse_amend "the last commit is already pushed (${on_remote% })."
fi
amend_from=""
$do_amend && amend_from=$(git log -1 --format='%h %s')

# ─── Lock ────────────────────────────────────────────────────────────────
# mkdir is atomic even across processes/sessions, so it doubles as a mutex.
# The cleanup trap is only registered AFTER we own the lock — registering it
# earlier would let a timed-out session rmdir the lock another session holds.
#
# The lock lives in the COMMON git dir, shared by every worktree of this repo —
# not in `--git-dir`, which inside a linked worktree is that worktree's private
# `.git/worktrees/<name>`. It sat there for a while, on the argument that the
# lock guards one index and every worktree has its own. That is true of the
# staging half of this script and misses the other half: the DB-lock check
# further down is documented (db-lock-check.sh's header) as running "while
# already holding this mutex, so two commits can never race each other", and a
# per-worktree lock made that sentence false — two slice worktrees each held
# their own lock and raced freely, in the one scenario azelf exists for. Found
# by two slices on consumer-a on 2026-09-23. Serializing every commit across
# worktrees costs seconds per commit, and nothing else.
#
# `--path-format=absolute` because the common dir is otherwise printed relative
# to the cwd, and the `cd` above already moved us.
git_common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
lock_dir="$git_common_dir/session-commit.lock"

# An mtime that cannot be read is not an age: the holder let go between the
# failed `mkdir` and the `stat`, and by now a third session may have the lock.
# It was once read as 0, which made the lock as old as the epoch and removed
# whichever lock was there (consumer-a, 2026-12-18). Go round again instead, and
# let `mkdir` decide.
#
# GNU's `-c` before BSD's `-f`: BSD stat refuses `-c` and prints nothing, while
# GNU stat takes `-f %m` for "the file system of these files" and prints a
# report on stdout before it fails.
waited=0
while ! mkdir "$lock_dir" 2>/dev/null; do
  held="its age cannot be read"
  lock_mtime=$(stat -c %Y "$lock_dir" 2>/dev/null || stat -f %m "$lock_dir" 2>/dev/null || true)
  if [[ "$lock_mtime" =~ ^[0-9]+$ ]]; then
    lock_age=$(( $(date +%s) - lock_mtime ))
    held="lock held ~${lock_age}s"
    if [[ $lock_age -gt $LOCK_STALE_SECONDS ]]; then
      echo "⚠️  stale lock (${lock_age}s old) — a session likely crashed mid-commit. Taking over." >&2
      rmdir "$lock_dir" 2>/dev/null || true
      continue
    fi
  fi
  if [[ $waited -ge $LOCK_WAIT_SECONDS ]]; then
    echo "error: another session is committing right now ($held). Try again shortly." >&2
    exit 1
  fi
  sleep 1
  waited=$((waited + 1))
done

# The DB lock's claim, when this run took it for its own commit on the base
# branch: the mark it was taken with, empty otherwise. See the DB-lock block
# below. Given back once the commit exists, and by the trap on every other way
# out, before this mutex goes.
db_claim=""
release_db_claim() {
  [[ -n "$db_claim" ]] || return 0
  local mark="$db_claim"
  db_claim=""
  "$SLICE_AZELF_DIR/scripts/db-lock.sh" release --commit "$mark" 2>&1 | sed 's/^/  /' ||
    echo "⚠️  could not release the DB lock — see ./scripts/db-lock.sh status" >&2
}
trap 'release_db_claim; rmdir "$lock_dir" 2>/dev/null || true' EXIT

# ─── Push ───────────────────────────────────────────────────────────────
# Fetch, and send only what fast-forwards. Under the lock, for both callers:
# the commit path below, and `--push` alone.
push_branch() {
  if git rev-parse --verify -q "origin/$branch" >/dev/null; then
    if git merge-base --is-ancestor "origin/$branch" HEAD; then
      git push origin "HEAD:$branch"
    else
      echo "error: origin/$branch has commits you don't have — pull/rebase before pushing." >&2
      exit 1
    fi
  else
    git push -u origin "HEAD:$branch"
  fi
  echo "✓ pushed to origin/$branch"
}

if $push_only; then
  branch=$(git rev-parse --abbrev-ref HEAD)
  git fetch origin "$branch" 2>/dev/null || true
  if git rev-parse --verify -q "origin/$branch" >/dev/null; then
    if ! git merge-base --is-ancestor "origin/$branch" HEAD; then
      echo "error: origin/$branch has commits you don't have — pull/rebase before pushing." >&2
      exit 1
    fi
    ahead=$(git log --oneline "origin/$branch..HEAD")
    if [[ -z "$ahead" ]]; then
      echo "nothing to push — origin/$branch already has HEAD."
      exit 0
    fi
    echo "── to push to origin/$branch ────────────────────"
    printf '%s\n' "$ahead"
    echo "──────────────────────────────────────────────────"
    count=$(printf '%s\n' "$ahead" | wc -l | tr -d ' ')
  else
    echo "origin/$branch does not exist yet — this push creates it."
    count="every"
  fi
  if ! $auto_yes; then
    read -r -p "Push $count commit(s) to origin/$branch? [y/N] " reply
    if [[ ! "$reply" =~ ^[Yy]$ ]]; then
      echo "Aborted — nothing pushed."
      exit 1
    fi
  fi
  push_branch
  exit 0
fi

# ─── Stage + review ─────────────────────────────────────────────────────
# An amend with a message and no paths stages nothing: everything from here to
# the question is about paths, so it is skipped.
if [[ ${#paths[@]} -gt 0 ]]; then
echo "── working tree status ──────────────────────────"
git status --short
echo "──────────────────────────────────────────────────"

# A path already removed by `git rm`, or moved away by `git mv`, is in neither
# the worktree nor the index, and `git add` refuses it: "pathspec did not
# match any files". `git commit -- <path>` accepts it, so such a path is left
# out of the add and kept in the commit's pathspec below, which is what
# records the deletion or the rename. Only a path HEAD still has is left out:
# one that matches nothing anywhere is a typo, and git's error for it stands.
add_paths=()
for p in "${paths[@]}"; do
  if [[ ! -e "$p" && ! -L "$p" ]] &&
     ! git ls-files --error-unmatch -- "$p" >/dev/null 2>&1 &&
     [[ -n "$(git ls-tree -r --name-only HEAD -- "$p" 2>/dev/null)" ]]; then
    continue
  fi
  add_paths+=("$p")
done
if [[ ${#add_paths[@]} -gt 0 ]]; then
  git add -- "${add_paths[@]}"
fi

# The index can hold staged entries this commit does not name. In the main
# checkout it is shared across sessions, and one is likely left by another
# (memory: project-shared-tree-commit-race, the "MM" tell). A linked worktree
# has an index of its own, so there they are this session's, and the message
# blames nobody: a slice on consumer-b once stopped to look for the other
# session (2026-12-10).
#
# A bare `git commit` would sweep them in — so name them, and commit with an
# explicit pathspec below so they can't ride along either way. Let git resolve
# both pathspecs itself (not string-match args against filenames) so
# a directory/glob arg like `components/foo/` is handled correctly.
foreign=$(comm -23 \
  <(git diff --cached --name-only | sort) \
  <(git diff --cached --name-only -- "${paths[@]}" | sort))
if [[ -n "$foreign" ]]; then
  if [[ "$(git rev-parse --path-format=absolute --git-dir)" == "$git_common_dir" ]]; then
    echo "⚠️  index also has staged entries you didn't name (likely another session's):" >&2
  else
    echo "note: staged in this worktree and not part of this commit:" >&2
  fi
  echo "$foreign" | sed 's/^/    /' >&2
  echo "   Not committing them — this commit is pathspec-limited to your paths." >&2
fi

echo "── staged for this commit ───────────────────────"
git diff --cached --stat -- "${paths[@]}"
echo "──────────────────────────────────────────────────"

# ─── DB lock ────────────────────────────────────────────────────────────
# Only relevant when this commit itself touches an exclusive path — see
# slice.config.ts's exclusiveLockPaths, scripts/db-lock-check.sh and
# docs/adr/0001-parallel-slice-sessions.md.
#
# A commit that touches those paths REQUIRES THE CLAIM (scripts/db-lock.sh),
# and this is where that is checked: `claim` is idempotent for the owner, wins
# the lock if nobody holds it — a slice that wrote its migration before
# claiming is not punished, it is just late — and is refused, with the owner
# named, by everyone else. There is no --force here, on purpose: the lock
# guards a live database, and an override on it belongs to the operator
# (`db-lock.sh transfer`, from the main checkout, logged), never to the
# session that wants past it. The scan of other worktrees runs inside the
# claim as its backstop; for the owner it prints as a warning, because the
# claim is the authority and a warning is what gets a skipped protocol seen.
#
# In a slice the claim is then held until the branch lands. On the base branch
# nothing lands, so there the claim is made with a mark (`--commit`), and this
# run releases what it took itself as soon as it is over. A claim that was there
# before is not touched, only named.
#
# Under this script's own commit mutex, so two commits never reach this point
# at once. NOTE: source by a path relative to repo root, not `dirname "$0"` —
# we already `cd`'d to repo root above, so re-deriving from $0 here would
# resolve relative to the NEW cwd instead of the ORIGINAL invocation dir.
#
# Two pathspecs can't be ANDed by git, so the exclusive paths are matched as a
# regex (db_lock_re) over the file list this commit is actually staging,
# rather than by asking git a second question. The package's own copy of
# db-lock.sh is run, not the consumer's shim: this script is in the commit
# path, and a consumer that has not re-run `azelf init` since the lock became
# a claim has no shim yet.
if [[ ${#SLICE_EXCLUSIVE_LOCK_PATHS[@]} -gt 0 ]]; then
  source "scripts/db-lock-check.sh"
  if git diff --cached --name-only -- "${paths[@]}" | grep -qE "$(db_lock_re)"; then
    # Set before the claim, so the trap knows of it from the moment it is held.
    if [[ "$(git rev-parse --abbrev-ref HEAD)" == "$SLICE_BASE_BRANCH" ]]; then
      db_claim="$$.$(date +%s).$RANDOM"
    fi
    if claim_out=$("$SLICE_AZELF_DIR/scripts/db-lock.sh" claim ${db_claim:+--commit "$db_claim"} 2>&1); then
      printf '%s\n' "$claim_out" | sed 's/^/  /'
    else
      db_claim=""
      echo "error: this commit touches ${SLICE_EXCLUSIVE_LOCK_PATHS[*]}, and the DB lock is not yours:" >&2
      printf '%s\n' "$claim_out" | sed 's/^/       /' >&2
      echo "       Nothing was committed. Only one worktree may touch those paths at a time." >&2
      git reset -- "${paths[@]}" >/dev/null
      exit 1
    fi
  fi
fi
fi # paths given

# The terminal was checked at the top; this is only the question. An abort
# unstages what this run staged, as the DB-lock refusal above does, so the
# index is left as it was found (give or take a `git rm` it staged earlier,
# which comes back as an unstaged deletion).
if ! $auto_yes; then
  if ! $do_amend; then
    question="Commit the ${#paths[@]} path(s) above?"
  elif [[ ${#paths[@]} -gt 0 ]]; then
    question="Amend $amend_from with the ${#paths[@]} path(s) above?"
  else
    question="Reword $amend_from?"
  fi
  read -r -p "$question [y/N] " reply
  if [[ ! "$reply" =~ ^[Yy]$ ]]; then
    [[ ${#paths[@]} -eq 0 ]] || git reset -q -- "${paths[@]}" || true
    echo "Aborted — nothing committed, and nothing left staged."
    exit 1
  fi
fi

# The message: -F, -m, or for an amend without one, the old message.
if [[ -n "$message_file" ]]; then
  message_args=(-F "$message_file")
elif [[ -n "$message" ]]; then
  message_args=(-m "$message")
else
  message_args=(--no-edit)
fi
if ! $do_amend; then
  git commit "${message_args[@]}" -- "${paths[@]}"
  echo "✓ committed: $(git log -1 --format='%h %s')"
elif [[ ${#paths[@]} -gt 0 ]]; then
  # A pathspec commits those paths onto the last commit's tree: what it had
  # stays, and a stray staged entry does not ride along.
  git commit -q --amend "${message_args[@]}" -- "${paths[@]}"
else
  # `--only` with no paths: the tree stays the last commit's, whatever the
  # index holds. Only the message changes.
  git commit -q --amend --only "${message_args[@]}"
fi
if $do_amend; then
  echo "✓ amended: ${amend_from%% *} → $(git log -1 --format='%h %s')"
fi
# Before the push: the lock waits for the change to be on the base branch, and
# it is, whatever the push does.
release_db_claim

# ─── Optional push ──────────────────────────────────────────────────────
if $do_push; then
  branch=$(git rev-parse --abbrev-ref HEAD)
  git fetch origin "$branch" 2>/dev/null || true
  push_branch
fi

# ─── Commit-time gates ──────────────────────────────────────────────────
# The gates slice.config.ts marks `atCommit`, on what was just committed, so a
# red one is seen when it is made and not at the end of the build (consumer-b's
# Backend #197). Only in a slice worktree: the main checkout has no diff
# against its base. Advice only, so `|| true`: the commit stands, and this exit
# is the commit's. The land runs the same gates, and that is the verdict.
#
# With the commit lock released first: every other session's commit waits on
# it, and gives up after LOCK_WAIT_SECONDS. The trap goes before the lock, or
# it would remove another session's lock at exit, once that one had taken it.
if [[ -f .slice-ticket.md && -n "${SLICE_HAS_AT_COMMIT_GATES:-}" ]]; then
  trap - EXIT
  rmdir "$lock_dir" 2>/dev/null || true
  bun "$SLICE_AZELF_DIR/scripts/slice-run.ts" --gates --at-commit || true
fi
