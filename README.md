# azelf

**Parallel agent slices: one ticket, one worktree, one session, gated landing.**

A dispatcher reads ready tickets and their blocking edges from your tracker, works
out which ones can run at once, preps a git worktree per ticket, opens a terminal
session in each, and lands the finished ones — re-running the gates itself, because
"the agent said its gates were green" is not a check.

```
── reading the plan from github ──────────────────────
  wave 1   #17  #18  #21
  wave 2   #19          (blocked by #17)
  wave 3   #20          (blocked by #19)

  ✓ #17 landed        ✓ #18 landed
  ✗ #21 did not land — the gates are red
     worktree: /…/repo-ticket-21
     [r] retry now   [f] land anyway   [p] park it   [q] stop the run
```

---

## Contents

- [What problem this solves](#what-problem-this-solves)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [CLI reference](#cli-reference)
- [Configuration reference](#configuration-reference)
- [The five seams](#the-five-seams)
  - [Gates](#gates) · [Tracker](#tracker) · [Launcher](#launcher) · [Agent](#agent) · [Effort per ticket](#effort-per-ticket) · [wrapCommand](#wrapcommand)
- [Where tickets come from](#where-tickets-come-from)
- [The exclusive lock](#the-exclusive-lock)
- [When two slices touch the same file](#when-two-slices-touch-the-same-file)
  - [Quieting the paths that never matter](#quieting-the-paths-that-never-matter)
- [When a slice will not land](#when-a-slice-will-not-land)
  - [Letting an agent resolve a rebase conflict](#letting-an-agent-resolve-a-rebase-conflict)
  - [A clean rebase that turns a gate red](#a-clean-rebase-that-turns-a-gate-red)
  - [What retries a parked slice](#what-retries-a-parked-slice)
  - [A session that never comes up](#a-session-that-never-comes-up)
  - [A session that leaves without finishing](#a-session-that-leaves-without-finishing)
  - [Fixing a slice by hand while the dispatcher runs](#fixing-a-slice-by-hand-while-the-dispatcher-runs)
  - [A check after every land](#a-check-after-every-land)
  - [CI on the base after a land](#ci-on-the-base-after-a-land)
- [Two dispatchers on one repo](#two-dispatchers-on-one-repo)
- [In a coding agent](#in-a-coding-agent)
- [Sandboxing](#sandboxing)
- [Runtime and limitations](#runtime-and-limitations)
- [Troubleshooting](#troubleshooting)
- [Repository layout](#repository-layout)
- [Design notes](#design-notes)
- [License](#license)

---

## What problem this solves

Running one coding agent is easy. Running six without them colliding is not.

They share a checkout, so two agents editing the same tree corrupt each other's
work. They share a branch, so landing becomes a merge problem nobody asked for.
They finish at different times and in the wrong order, so a ticket that was blocked
when the run started is unblocked twenty minutes later and nothing notices. And the
part that actually costs you: **an agent reporting its own success is not evidence.**
The gates have to be re-run by something that has no stake in the answer.

azelf is the piece that handles all four. It is not an agent and does not write code.
It decides what may run, isolates each run, and decides what may land.

## How it works

The life of one slice, end to end:

1. **Plan.** The dispatcher asks the tracker for every open ticket carrying your
   ready label, plus each one's blocking edges. It assigns waves — wave 1 is
   everything with no open blockers, wave 2 is everything blocked only by wave 1,
   and so on — and prints the tree with the reason each held-back ticket is held.
2. **Prep.** For each ticket in the current wave it creates a branch from
   `baseBranch` (local `baseBranch` when it is ahead of origin, since the first
   land pushes those commits anyway, and the plan names them; a `baseBranch` that
   has diverged from origin stops the dispatch) and a git worktree outside the
   repo, copies in the gitignored files
   a fresh worktree never gets (`provisionCopy`), and writes the ticket body to
   `.slice-ticket.md` **inside the worktree**.
3. **Launch.** The launcher opens a terminal in that worktree running your agent
   with `startPrompt` as its opening instruction. The agent reads `.slice-ticket.md`,
   builds only that ticket, commits, and stops when its own gates are green, saying
   so with `./scripts/slice-finished.sh` and its report. You read the report
   (`.slice-finished` in that worktree, named by the run) and run
   `./scripts/slice-done.sh` there to release it. Under `--auto` the session is told
   to run that itself; without `--auto` it is told not to.
4. **Land.** The dispatcher notices the ready marker, rebases the branch onto
   `baseBranch`, **re-runs every gate itself**, optionally asks a headless agent to
   review the diff against the ticket text, fast-forward-merges, and **pushes
   `baseBranch` to origin**. The review is on under `--auto` and off without it
   unless you pass `--review`. Landing closes the ticket, which clears the blocking
   edge, which releases the next wave.
5. **Escalate.** If any of those four steps fails, it stops and asks you — once,
   with the reason and the worktree path on screen. It never lands anything that
   failed a check.

Two invariants hold the whole thing together:

- **Every gate is read-only.** Enforced: the runner checks `git status` after each
  gate and fails the land by name if one wrote anything. `biome check <files>`
  observes; `bun run format` rewrites the tree. A gate that edits dirties the
  worktree it is judging and lands changes nobody reviewed.
- **The dispatcher trusts nothing it did not run.** The agent's claim of green
  gates is a hint about timing, not a result.

## Requirements

| | |
| --- | --- |
| **bun** ≥ 1.2 | required, including for Python projects — see [Runtime](#runtime-and-limitations) |
| **git** with worktree support | 2.5+, so effectively any git |
| **`gh`**, authenticated | only if you use the `github()` tracker or the `ciRuns()` gate |
| a coding agent on PATH | `claude`, `codex`, or whatever you point `custom()` at |
| macOS or Linux | the shell half is POSIX sh / bash 3.2 compatible |
| **any terminal** | no PARTICULAR terminal is needed; `warp()` and `tmux()` are optional conveniences |

## Install

```sh
bun add -d @chintonicc/azelf
bun node_modules/@chintonicc/azelf/bin/azelf.ts init   # once; it writes ./scripts/azelf
./scripts/azelf run --plan
```

`init` reads your `package.json` (or `pyproject.toml`) and writes a `slice.config.ts`
that already fits — Expo, Next.js, plain TypeScript and Python, with the right test,
typecheck and lint gates for the package manager you actually use. Detection is
shallow and every generated line says what it assumed, so a wrong guess is cheap to
correct. A tool it cannot find is written in commented out rather than left to fail
every slice.

It also does the two things a README would otherwise ask you to do by hand and you
would skip:

- writes sixteen marker patterns to **`.git/info/exclude`**, never `.gitignore`
  (which `@expo/fingerprint` hashes raw, so an entry there moves an Expo app's
  runtime version and strands OTA updates until the next production build);
- writes shims into `scripts/` so `./scripts/session-commit.sh` and friends work
  by the names your docs and habits already use.

`azelf init --hook` additionally installs the shell autostart block into your rc
file, keeping a backup. It is opt-in because it edits a file outside your repo.

Everything `init` does is idempotent and delimited: run it again and it tells you
what is already current rather than appending a second copy. It upgrades only files
still carrying its generated marker and leaves anything you have edited alone,
saying so.

### What `init` writes

| path | what it is |
| --- | --- |
| `slice.config.ts` | your config, stack-detected, meant to be edited |
| `scripts/slice-session.sh` | shim — prep and open one slice |
| `scripts/slice-done.sh` | shim — a slice is marked ready to land, with its report for the ticket: the act that lands |
| `scripts/slice-finished.sh` | shim — a session says its turn is over, with its report; lands nothing |
| `scripts/slice-land.sh` | shim — rebase, gate and fast-forward one branch |
| `scripts/session-commit.sh` | shim — commit with explicit paths |
| `scripts/db-lock-check.sh` | shim — the exclusive-path lock's check, sourced |
| `scripts/db-lock.sh` | shim — claim, release, transfer the exclusive-path lock |
| `scripts/format.sh` | shim — the write half of the formatter, run by hand |
| `scripts/slice-config.sh` | shim — the shell's view of your config |
| `scripts/slice-gates.sh` | shim — the landing gates on a worktree, as the land runs them |
| `scripts/slice-on-base.sh` | shim — one command at the slice's base, without its changes (`azelf on-base`) |
| `scripts/slice-refresh.sh` | shim — install and regenerate what a rebase by hand brought (`azelf refresh`) |
| `scripts/slice-push-main.sh` | shim — push a hand merge of the base branch, under the land lock |
| `scripts/azelf` | the launcher — `./scripts/azelf run --plan` and every other verb |
| `.claude/commands/azelf.md` | the `/azelf` command |
| `.claude/skills/slice/SKILL.md` | the `slice` skill |
| `.git/info/exclude` | sixteen marker patterns, in a delimited block |

Shims resolve the package at run time via `$AZELF_DIR`, else
`node_modules/@chintonicc/azelf` in the **main checkout** — also from inside a slice
worktree, so a whole wave runs the one version you installed there, whatever the
worktree's own `bun install` left behind — else the worktree's own copy. They act on
the tree they were run in either way, and are a few lines of logic, safe to commit.
After a pin bump, `bun install --force` and `azelf init` in the main checkout. Commit
the result or not: a worktree's prep copies in every file of this table, except
`slice.config.ts` and the exclude block, that the main checkout has untracked and the
worktree lacks — by azelf's own list, so a shim added by a later version is there
without anyone editing `provisionCopy`.

`./scripts/azelf` is the launcher: the same resolution, running the CLI through bun.
Every command in this README goes through it rather than `bunx azelf`, because in a
repo without `node_modules/.bin/azelf` — a Python repo, an npm repo whose lockfile
cannot list this package — bunx finds no local binary and asks the registry, where the
name `azelf` is taken by something else. consumer-b downloaded a stranger's package
that way on the road to "could not determine executable to run". The launcher can
reach nothing but the package.

A repo that cannot take azelf as a dependency runs it from a checkout instead: a
Python repo with no `package.json`, or an npm repo whose CI `npm ci` would refuse a
dependency its lockfile does not list. Set `AZELF_DIR` to the checkout and run the
CLI as `bun $AZELF_DIR/bin/azelf.ts`. `slice.config.ts` still imports
`@chintonicc/azelf`, and the loader points that import at the package that is
running, so no `node_modules` is needed. Only `slice.config.ts` itself is rewritten:
a helper module it imports cannot import the package by name. If the repo's
`tsconfig` or linter covers its root, exclude `slice.config.ts` there, since tsc
cannot resolve the name either. Give azelf a checkout of its own, not one you edit,
or every slice runs your uncommitted changes.

A bump during a wave splits it: a running dispatcher keeps the code it started with,
and every session and land it starts after that runs the new scripts. It shows its
version at the start and says so the first round the install differs:

```
  azelf changed under this run: a3899a5 → 6383445. This dispatcher is still running a3899a5; the sessions and lands it starts run 6383445 from now on. Restart it (the same command) when nothing is landing.
```

## Quick start

```sh
# 1. label some issues
gh issue edit 17 --add-label ready-for-agent
gh issue edit 18 --add-label ready-for-agent

# 2. see what would happen — reads only, opens nothing
./scripts/azelf run --plan

# 3. open sessions for one wave
./scripts/azelf run

# 4. …the agents work. When one stops, read its report and release it from its
#    worktree with ./scripts/slice-done.sh (under --auto it does that itself)

# 5. land whatever is ready, then stop
./scripts/azelf run --once
```

Once you trust it, the whole thing is one command:

```sh
./scripts/azelf run --auto
```

which dispatches, waits, lands, releases the next wave, and repeats until nothing
is left — asking you only when something genuinely needs a decision.

## CLI reference

### `azelf init [--hook] [--codex]`

Installs into the repo you are standing in.

| flag | effect |
| --- | --- |
| `--hook` | also install the shell autostart block into your rc file (backs it up) |
| `--codex` | also write `/azelf` to `~/.codex/prompts/azelf.md`, frontmatter stripped |

### `azelf run [flags] [ticket ids…]`

| flag | effect |
| --- | --- |
| *(none)* | prep and open the current wave |
| `<ids…>` | prep and open exactly these tickets, ignoring the ready label and the hierarchy — the plan says what it overrode |
| `--plan` | print the wave tree and exit — reads only, opens nothing |
| `--auto` | dispatch, wait, land, release the next wave, repeat until done |
| `--once` | one round only: land what is ready, then stop |
| `--gates [ids…]` | run only the landing gates against existing worktrees, and exit; without ids, the worktree you are in |
| `--no-lock` | with `--gates`: do not wait for the gate lock (what `azelf gates` passes) |
| `--keep-going` | with `--gates`: go on after a red gate and report every one; a land always stops at the first |
| `--on-base [id] -- <cmd…>` | run one command at the slice's merge base, in a throwaway checkout; without an id, the worktree you are in (what `azelf on-base` passes) |
| `--refresh [id]` | after a rebase by hand: install and run the `refresh` steps for what the base brought; without an id, the worktree you are in (what `azelf refresh` passes) |
| `--at-commit` | with `--gates`: only the [`atCommit`](#gates) gates of the slice you are in, on the tree as it is, as a warning that always exits 0 (what `session-commit.sh` runs) |
| `--sync-edges [-y]` | record the blockers ticket bodies claim, then exit — the one write that is not a close |
| `--ignore-body-blockers` | dispatch although a body names an open blocker the tracker has no edge for |
| `--max <n>` | cap concurrent slices (default: the widest wave in the plan); one that waits on a held DB lock does not count |
| `--interval <s>` | seconds between rounds (default 30) |
| `--no-start` | prep the worktree but do not open a session |
| `--review` | ask the agent to review the diff before landing (implied by `--auto`) |
| `--no-review` | never review, even under `--auto` |
| `--auto-resolve` | hand a rebase conflict to the agent without asking (implied by `--auto`) |
| `--no-auto-resolve` | never let an agent resolve a rebase conflict — park it, as before |
| `--no-ci` | skip the gates that wait for CI (`ciRuns`) in this run, and note each land in `.slice-reviews/landed-without-ci.md`; see [CI as a gate](#ci-as-a-gate) |
| `-y`, `--yes` | non-interactive: park on any failure instead of asking |
| `--retry <id>` | what `azelf retry` runs |
| `--relaunch <id>` | what `azelf relaunch` runs |
| `--drain [id] [--off]` | what `azelf drain` runs |
| `--first <id…>` | what `azelf first` runs |
| `--stop [id]` | what `azelf stop` runs |
| `-h`, `--help` | print every flag and exit |

`--gates` is how you check a slice by hand — no tracker call, no rebase, no land.
The worktree is judged exactly as it sits. A gate that judges the pushed commit
(`ciRuns`) is skipped, and said to run at the land. `azelf gates` is the same thing
from inside a worktree; see below.

A flag it does not know exits 64 (`unknown flag --hepl — azelf run --help lists them`)
instead of being ignored, which is how `--help` once turned into a full plan and a
`proceed?`.

While a run waits, its round line is printed only when its counts change, and again
every ten minutes so a quiet run is not mistaken for a hung one:

```
[round 12] 2 running · 1 blocked · 5 open — land one to advance
```

`SLICE_HEARTBEAT_SECONDS` sets that interval, and `0` prints it every round.
The `DB lock held by:` block follows the same rule. When a held lock frees, the run
says `[round N] DB lock free` once.

The line is counted after the round's land. `blocked` means a ticket has an open
blocker and nothing else. Two more counts appear only when they are not zero:
`N to land` for slices that are done and waiting their turn (one lands per round),
and `N queued` for slices that could start but have no slot, no disk or no lock:

```
[round 14] 1 running · 2 to land · 1 queued · 0 blocked · 4 open — land one to advance
```

Free slots go to the slices that already have a worktree first (one sent back to a
session, for example), then to new tickets, both in plan order. In that order a ticket
that [another repo waits for](#a-ticket-another-repo-waits-for-goes-first) is before the
others, and [`azelf first`](#azelf-first-ticket) changes it while the run goes. A slice
that is done takes no slot, even while its agent is still open at its prompt. Nor does one that
[waits on the DB lock](#the-exclusive-lock) while another holds it, once its
worktree has not changed for two rounds. `N waiting for the lock` counts those, and
appears only when it is not zero:

```
[round 21] 1 running · 1 waiting for the lock · 0 blocked · 2 open — land one to advance
```

When the lock frees, or when its worktree changes again, such a slice is `running` again
and takes a slot. More sessions than `--max` can be open then. None is ended for that, and
nothing new starts until fewer than `--max` count.

With `--auto`, a slice that finishes in the middle of a round, after the round has looked for
lands, keeps its slot until the next one. That round comes at once and looks for lands first,
so the slot can go to a ticket that waited for just this land.

`N waiting on a human` appears the same way, for tickets held by a `humanLabel`
ticket (see [Epics are excluded from the plan](#epics-are-excluded-from-the-plan)).
So does `N paused`, for tickets whose ready label was taken off (see
[Pausing a ticket](#pausing-a-ticket)), `N waiting on startCheck`, for tickets your
own check does not let start yet, and `N startCheck failing`, for tickets it gave no answer
about (see [A check before a ticket starts](#a-check-before-a-ticket-starts)). None of them
are in the `open` count.

`N waiting for you` appears when a session has said its turn is over with
`./scripts/slice-finished.sh` — the ending of a run without `--auto`. Its shell is
still alive, so it would otherwise count as running; on consumer-b three sessions were
done inside ten minutes and the run said `3 running` for hours. The marker holds the
head it was said at and the session's report, the run names the report once, and
nothing lands until you run `./scripts/slice-done.sh` in that worktree:

```
[round 9] #89 finished its turn at 3f2a1c0 — report in /…/consumer-b-ticket-89/.slice-finished
  read it, then ./scripts/slice-done.sh there lands it, or tell the session to go on
```

A commit after the marker makes it stale — the session went on — and the slice is
running again. `--stuck` is the same marker for "the gates will not go green" or "the
DB lock is held": the line says `#89 is stuck: <the report's first line>`. One that waits
on the lock is counted as `N waiting for the lock` for as long as it takes no slot. A run that
exits with such slices open lists them under `waiting for you` at the end.

`N quiet` appears when a live session has shown no sign of work for
`quietAfterMinutes` (30 by default): no changed file in its worktree, no commit, and no
write to its Claude Code transcript when one is found under `~/.claude/projects/`. On
consumer-b a session died when the Mac slept, with 30 files uncommitted, and the run
said `1 running` for an hour and a half. The run says it once per stretch of quiet,
and lists quiet sessions at the end. It types nothing into the tab; a session that is
thinking is quiet too. A [held](#fixing-a-slice-by-hand-while-the-dispatcher-runs) slice
is never called quiet: it gets a reminder of its hold instead.

```
[round 31] #95 has been quiet for 34 min — no changed file, no commit, nothing in its transcript since 21:13
  its session may have stopped (the Mac slept, an API error), be waiting at its prompt, or still be thinking: look at its tab
```

**A session an API error cut off is started again**, under `--auto`. When the Mac sleeps
during a response, or the connection is lost, Claude Code ends the turn with an error and
waits at its prompt. On consumer-a one slice lost its turn four times in a day that way.
The run reads the end of the session's transcript. When the last thing said there is such
an error, and nothing has moved for five minutes since then or since the Mac woke, it
ends the session and starts the slice again in the same worktree, with its commits and
its uncommitted files:

```
[round 12] #95: an API error cut its session off at 21:13 — ending it, to start the slice again (1 of 3 in this run); its commits and uncommitted files stay
  it said: API Error: Your computer went to sleep mid-response. The response above may be incomplete.
```

- **Three times per slice and run.** After that the quiet line comes as above, and names
  the error.
- **Not** for a slice that is held, done, paused, waiting for you or for the DB lock, or
  that has a rebase in progress; not for a session started without `--auto`, nor while the
  tracker cannot be reached or a subagent still writes.
- **Not** for a session that handed its slice over and was answered since, in its tab or by
  a message from another session. The answer is only in that session, and a new one would
  ask again or decide by itself. The quiet line names the error.
- **An error that is not about the connection is only reported**, at once and with its
  text: a usage limit reached, signed out. A new session would run into it as well.
- **Without `--auto`, and with `--once`,** nothing is ended. The quiet line names the error.

`quietAfterMinutes` does not change any of this. Only Claude Code's transcripts are read;
another agent's session is quiet, as above.

On macOS the run keeps the machine awake while it lasts (`caffeinate -is -w <its pid>`,
which ends with it); `keepAwake: false` turns that off. Not for `--once`. That holds
only on mains power: on battery a closed lid sleeps the Mac anyway. So the run says
when it is on battery, at the start and at each change to it, and after a sleep it
says how long it was paused:

```
  on battery: closing the lid puts this Mac to sleep, caffeinate or not, and the run and its sessions pause until it wakes. Keep the lid open, or plug it in.
  this Mac was asleep, or this run was stopped, for about 47 min between 21:13 and 22:00; the run was paused, and so were its sessions
```

A tracker read that fails mid-run (a `gh` call that times out, an `EOF`, a VPN
reconnecting) does not end the run. The ticket keeps its last state, the run says so
once, and once more when the tracker answers again:

```
[round 45] couldn't read #114 from GitHub — keeping its last state, trying again next round: Post "https://api.github.com/graphql": EOF
[round 47] GitHub answers again (#114 unreadable for 2 rounds)
```

Only when every read has failed for 30 minutes does the run stop
(`SLICE_TRACKER_OUTAGE_SECONDS` changes that). When the Mac sleeps, the 30 minutes start
again at the wake, at the start of a run too. A ticket this run landed is never
started again, even if the close after its land failed. The dispatcher retries that
close every round, and a run that ends with it still unconfirmed lists it under
`landed, not seen closed`.

Below that, a network failure is tried again where it happens: every `gh` call of the
GitHub adapter (after 2, 8 and 20 seconds, then one attempt per call for a minute), the
`ciRuns` gate's first look and its push, and `slice-land.sh`'s fetch and push (after 5 and
15 seconds, before anything is undone). What counts is one list in `scripts/slice-net.ts`:
a 404, a sign-in problem and a rate limit are not on it. When the retries run out, the
message says origin could not be reached, not that it refused.

An outage while the plan is being read is waited out under `-y`, a read a minute up to the
same 30 minutes, and without `-y` it is said at once. Either way it ends in one line and exit
75, which a wrapper that restarts a run can read as "try again later":

```
  ✗ tracker unreachable: gh issue view 179 --json title,state,labels,url (read tcp …: i/o timeout)
```

A tracker of your own can throw `TrackerUnavailable` (exported) to get the same. Anything
else thrown at that point is a bug, and keeps its stack.

A run that stops with work left (everything parked, the disk below `minFreeDiskGb`,
a [lockfile on the base](#a-lockfile-that-does-not-match) that does not match, the tracker gone, [no session that comes up](#a-session-that-never-comes-up) for any ticket, an error in a round, or [`azelf drain`](#azelf-drain-ticket---off)) ends
with the command that picks it up again: the same flags minus `--once`, and the tickets it left open. A restart adopts
the sessions that are still running.

Ctrl-C, or a `kill`, stops a run the same way. The first signal ends the round and
prints that ending, then exits 130 (SIGINT) or 143 (SIGTERM); a second one quits at
once. Either way the run's ticket claims are released. Ctrl-C reaches a gate or
resolver in progress too, and it stops; a `kill` sent to the dispatcher alone waits for
it. At a question (`proceed? [y/N]`) Ctrl-C quits at once, as it always did. For a run
without a tab there is [`azelf stop`](#azelf-stop-ticket), which finds the pid.

```
  To pick the run up again:

    ./scripts/azelf run --auto -y 43 55
```

### `azelf drain [<ticket>] [--off]`

Lets the running dispatcher finish what has started and start nothing new. This is how to
slow a run down: the labels stay as they are, and the sessions that are working still land.
On consumer-b the ready label was taken off 28 tickets for this, and put back later.

```
./scripts/azelf drain
  ✓ the running dispatcher (pid 45696, since 14:55) starts nothing new from its next round. What has a worktree still lands, and then the run ends
  azelf drain --off takes it back until then
```

The run says it once and marks its round line. When nothing that has started can go on, it
lists what has not started, and ends:

```
[round 31] draining — nothing new starts; #41, #43 go on, and the run ends when they are done
[round 31] 2 running · 3 queued · 4 blocked · 9 open — draining

  drained — nothing that has started can go on.

── not started (7) ────────────────────────
  #44 #45 #46 #47 #48 #49 #50

  To pick the run up again:

    ./scripts/azelf run --auto -y 44 45 46 47 48 49 50
```

- **"Started" means it has a worktree**, as for a [paused ticket](#pausing-a-ticket). A slice
  sent back after red gates or a BLOCK, one that waits for the DB lock and one whose session
  crashed go on, and get a new session when they need one.
- **The run waits for what it waits for without a drain**: an open session, a held worktree, a
  parked slice that is due a retry. A slice parked with nothing due is not waited for. It is in
  the parked list, and the command names it too. Nor is a slice that waits for the DB lock when
  a slice that does not go on holds it, whether its session is still open or not.
- **It is read** at the top of a round, again after a land, and before each new worktree.
- **Under `--parent`** no new child joins while the run drains. The children are read once more
  when it is done. One that was labelled meanwhile is in the list of what has not started, and
  the run ends as drained, not as complete.
- **`--off`** takes it back while the run is still going. After that, the command does.
- **Exit 1**, as for any run with work left, and then without the plan-level review. A run that
  has landed every ticket when it is done ends as it always does.

With several runs in the repo, name a ticket of the one you mean. Without one the command lists
them and exits 1. It also refuses a run that was started with an azelf older than this command,
which would never read the request: stop that run ([`azelf stop`](#azelf-stop-ticket)) and
start it again.

The request is a file beside the run's claims, `azelf-run-<pid>.drain`, with the run's start
time in it. The run takes it along when it ends. One that a killed run left behind does
nothing, and the next run removes it.

### `azelf first <ticket…>`

Moves tickets to the front of the run that is going, in the order you name them. A run takes
its tickets in the order of its plan, and this is how to change that without a restart. On
consumer-b one ticket held up 13 tickets in another repo, and waited three hours behind five
that held up none.

```
./scripts/azelf first 27 30
  ✓ the running dispatcher (pid 45696, since 14:55) takes #27, #30 first from now on. Its output says what moves, and why a ticket cannot start yet
```

The run says what it did:

```
[round 12] #27 goes first, after #21, which blocks it
[round 12] #30 goes first, but it is paused — no longer labelled ready-for-agent
```

- **Its open blockers in the run move up with it**, before it, however deep. Without them the
  move would do nothing for a blocked ticket.
- **What follows the run's order follows the new one**: which ticket gets the next free slot,
  which of the slices that are done lands first, which ticket of an `exclusiveLockLabel` group
  is next, and the command that picks the run up again. Under `--parent` that command names no
  tickets, so a restart has the old order.
- **It goes before a ticket that another repo waits for**, which the plan
  [puts first on its own](#a-ticket-another-repo-waits-for-goes-first). Only in this run: the
  next one asks who waits again, and puts those first.
- **Nothing is forced.** No session is ended, and a ticket that could not start before still
  cannot. The run says why: a blocker, in the run or in another repo, a
  [paused ticket](#pausing-a-ticket), one that [`startCheck`](#a-check-before-a-ticket-starts)
  refused, one that waits on a human, the DB lock, the one in flight
  of its `exclusiveLockLabel` group, or a run that [drains](#azelf-drain-ticket---off).
- **Two rules stay above it.** Slices that have a worktree get the free slots before new
  tickets, and a slice retried only because the base moved
  [lands after the others](#what-retries-a-parked-slice).
- **It is read** before a land is chosen, before the slots are given out, and before each new
  worktree. One that comes while a worktree is being made has the slots that are still free
  given out again, in the new order. And it is read before a stop prints the command that picks
  the run up again, so that command has the order too.

All the tickets must be in one run. One that no run has is refused, because this changes the
order and not the set, and so are tickets of two runs. A run started with an azelf older than
this command is refused as for `azelf drain`.

Each request is a file of its own beside the run's claims, `azelf-run-<pid>.first-…`. The run
reads them oldest first and deletes them, so the one asked for last is in front.

### `azelf stop [<ticket>]`

Stops the run that is going, without looking for its pid. A run that a session started in the
background has no tab for a Ctrl-C. On consumer-b the pid came from a file the session had
written for itself.

```
./scripts/azelf stop
  ✓ told this run to stop: azelf run --auto -y 40 41 (pid 45696, since 14:55), with #40 #41
  It finishes the round it is in first: a gate or a land in progress, and what it starts after that. Its own output then ends with the command that picks it up again
  Its sessions keep running, and nothing lands them until it is picked up
```

It sends SIGINT to the dispatcher itself, not to the `azelf run` around it, and the run does
with it what it does with any SIGINT: the normal ending, exit 130, its claims released.

- **It does not wait for the run to end.** Until it has, a new run on the same tickets is
  refused as "already being dispatched by another run". Asking twice does no harm.
- **A gate or a land in progress is finished first**, where Ctrl-C in the tab ends the gate too.
  The run sees the signal when its round is over, so the slot that a land frees can still be
  given to the next ticket. To have nothing start after that land, run `azelf drain` and then
  `azelf stop`.
- **Before its first round** a run has started nothing, and it ends at once, without the
  ending. The next run takes its claims over.
- **With several runs** in the repo, name a ticket of the one you mean. Without one the command
  lists them, stops none and exits 1. It exits 1 too when no run is going.
- **It works for a run of an older azelf**, which `azelf drain` and `azelf first` refuse.

[`azelf drain`](#azelf-drain-ticket---off) is the other way to end a run. A drained run stays
until its sessions are done, and lands them. A stopped one is gone after the round, and what
its sessions finish waits for the next run. Neither ends a session.

### `azelf retry <ticket>`

Retries a parked slice's land in the running dispatcher's next round, whatever it
parked on. It names the dispatcher that has the ticket (`the running dispatcher (pid
45696) retries #103 next round`), or says that none does; then `azelf run --auto
<ticket>` starts one. See [What retries a parked slice](#what-retries-a-parked-slice).

### `azelf relaunch <ticket>`

Sends a slice back to a new session in the same worktree, with the ticket as it reads
now and what its last land was refused for: the red gate's output, or the review's
finding. For a refusal that was right, where someone has to change the code, and for a
follow-up to a slice that already said done:

```
./scripts/azelf relaunch 136
  ✓ #136 goes back to a session, with the review's finding in /…/repo-ticket-136/.slice-reviews/last-block.md. Ended the old session (pid 45812).
  the running dispatcher (pid 45696) opens it next round
```

It removes what says the slice is finished, ends the session that said done if it is still
sitting at its prompt, and marks the worktree as a crash does, so the ordinary relaunch
path opens the session and rewrites `.slice-ticket.md`, which ends with a pointer to the
finding. With [`effort`](#effort-per-ticket) in the config, a slice that goes back with a
review's finding gets its next session one level up, and the line says which. What the old
session reported is
[kept for the ticket](#a-landed-ticket-carries-the-sessions-report). For a slice parked
on red gates the finding is what the gate said, the file a slice
[sent back by the run](#a-clean-rebase-that-turns-a-gate-red) gets too. Else it is
the last attempt in `.slice-reviews/ticket-<n>.md`, when its spec section says `VERDICT:
BLOCK`; otherwise there is none and the session starts without one. It also starts without
one when git does not ignore `.slice-reviews/` in the worktree, and the line says so. With no dispatcher
running, `azelf run --auto <ticket>` picks it up.

It refuses a worktree that is held, one with a git operation in progress, one with a session
running, and a slice whose land only has to finish.

### `azelf hold <ticket> [--by <who>] [--why <text>]` and `azelf release <ticket>`

Hold a slice's worktree while you work in it by hand, and give it back after:

```
./scripts/azelf hold 102 --why "re-porting onto #101"
  ✓ held #102 for alex — nothing lands, relaunches or removes it until azelf release 102
./scripts/azelf release 102
  ✓ released #102 — held by alex since 14:55 (re-porting onto #101)
  the running dispatcher (pid 45696) takes it back next round
```

`--by` defaults to `$USER`. A hold is git's own worktree lock
(`git worktree lock --reason "azelf hold: …"`), plus a `.slice-hold` note in the
worktree for whoever looks with `ls`. See
[Fixing a slice by hand while the dispatcher runs](#fixing-a-slice-by-hand-while-the-dispatcher-runs).
`hold` refuses a ticket with no worktree, and one that is already held, naming the
holder. `release` gives back only an azelf hold; for a lock someone put on with git
it names `git worktree unlock`.

### `azelf provision <ticket>`

Brings a worktree back to what a prep leaves, and launches nothing: for one
re-added by hand with `git worktree add`, which has the branch and nothing else. It
re-adds the worktree from the branch if git no longer lists it, copies the
`provisionCopy` files that are missing (and names the ones already there, which it
never overwrites), runs the install step (`install`, or what the lockfile says), and
rewrites `.slice-ticket.md`, `.slice-parent.md` and `.slice-refs.md`. It skips the ticket checks and
writes no `.slice-flags`. It works under a hold, and refuses while a session is
running in the worktree, or when there is neither a worktree nor a branch (`azelf run
<ticket>` starts it).

### `azelf gates [<ticket>] [--keep-going]`

Runs the landing gates on a slice's worktree as it sits, and exits with their
verdict: 0 when every gate that applies passes, 1 otherwise. From inside a worktree
the ticket is the branch's own; from the main checkout, name one. It is what a
session runs before it declares itself done, so the dispatcher's re-run at the land
finds nothing new. It asks about [bun's lockfile](#a-lockfile-that-does-not-match) first, as
the land does. A worktree has it as `./scripts/slice-gates.sh`, which is the
same command for a session without the binary on PATH.

No land, no rebase, no tracker call. A gate that waits for CI on the pushed commit
(`ciRuns`) is skipped with a line saying it runs at the land, and a `when`-scoped
gate the diff does not reach is skipped as at a land. It does not wait for the
[gate lock](#two-dispatchers-on-one-repo): a session's own check would otherwise sit
behind a land's gates, CI included, for nothing it needs. `azelf run --gates <ids…>`
is the by-hand form from the main checkout, and that one does wait.

It stops at the first red gate, as a land does. `--keep-going` goes on and reports
every one, which is what a session runs once before it says it is stuck, so that
whoever decides sees all of what is red. `.slice-reviews/last-gate.log` then holds
each red gate's output under its name. A gate that writes to the tree still ends the
run.

### `azelf on-base [<ticket>] -- <command…>`

Runs one command at the commit the slice's branch sits on (its merge base with the
base branch), without the slice's changes, and exits with the command's code. It is
for "did this fail before my change too?", and for a project that wants a suite
baseline as a pair of SHA and result. A worktree has it as
`./scripts/slice-on-base.sh -- <command…>`.

The command runs in a throwaway checkout beside the worktree, `<worktree>-on-base`.
It is installed like a prep (`install`, or what the lockfile says), not linked to the
slice's dependencies, and gets the `provisionCopy` files. An install still running
after `installTimeoutMinutes` is stopped, and the command is not run. The checkout is
removed afterwards, after a failure or a stop too. The output streams as it runs. When the base branch
has moved past the slice's base, the first line says by how many commits: rebase
first if the baseline should be the one the land will compare against.

The base's SHA, the command, the exit code, the time and the output's last 40 lines
go to `.slice-baseline` in the slice's worktree, overwritten each run. A land that
then moves the base says so in `.slice-landed.md`. It runs a command and not the
gates: on the base the gates would read an empty diff and pass for nothing.

### `azelf refresh [<ticket>]`

For after a rebase of a slice by hand. It does what the land does after its own rebase:
the install step (with `installTimeoutMinutes`) when the base brought a manifest or
lockfile, and each [`refresh`](#refreshing-after-a-rebase) step whose `when` matches what
it brought. A worktree has it as `./scripts/slice-refresh.sh`, and `slice-done.sh` names
it when it sends a session to rebase.

It commits nothing. A step can change tracked files, and those it lists as not committed
yet. With nothing due it says so in one line:

```
✓ #42: nothing to install or refresh — it is on main at 7a1b2c3d4e5f
```

It exits 1 when a step fails, or while a rebase is still in progress. In a worktree with
no record of its base (see [Refreshing after a rebase](#refreshing-after-a-rebase)) it
runs the install and every step.

### `azelf push-main`

Pushes the base branch from the main checkout, under the
[land lock](#two-dispatchers-on-one-repo), once it is a fast-forward of origin's. It
is for what lands by hand: a merge made in the main checkout of the dispatcher's clone,
or of any other clone of the same remote. It waits for a land that is pushing, and a
land waits for it, so the two queue instead of racing for origin with one of them
refused. It fetches under the lock, pushes a local base that is ahead of origin's, says
`nothing to push` for one that is level (exit 0), and refuses one that is behind or has
diverged (exit 1) without moving, merging or rebasing anything: the local base is left
exactly as it was, pushed or not. The verb takes no argument; the branch is the config's
`baseBranch`. A checkout set up with `azelf init` has it as
`./scripts/slice-push-main.sh`, and from a slice worktree it acts on the main checkout,
as `slice-land.sh` does.

```
  waiting for ticket/41's land (pid 48213, since 14:02:11) …
── pushing main ────────────────────────
✓ pushed main — origin/main is now 7a1b2c3 (2 commit(s))
```

### `azelf hook`

Prints the shell autostart block for pasting by hand. Useful if you would rather
not have `--hook` edit your rc file.

### The shims

Generated into `scripts/`, these are what a session inside a worktree uses:

```sh
./scripts/session-commit.sh -y -m "message" path/to/file   # commit, explicit paths; then the atCommit gates, as a warning
./scripts/session-commit.sh -y -F message.txt path/to/file # the message from a file (-F - reads stdin)
./scripts/session-commit.sh --push                         # push what is committed: fetch, fast-forward only
./scripts/session-commit.sh --amend -y path/to/docs.md      # into the last commit, message kept (slice worktree, not yet handed in or pushed)
./scripts/session-commit.sh --amend -y -m "message"        # only the last commit's message
./scripts/slice-done.sh                                    # mark ready to land — the act that lands and pushes (you, or the session under --auto)
./scripts/slice-done.sh -m "<report>"                      # the same, with a report for the ticket's close comment (-F <file>, -F - reads stdin)
./scripts/slice-done.sh --leave-conflict                   # the same, although the rebase conflicts: the resolver gets it
./scripts/slice-finished.sh -m "<report>"                  # the session's turn is over (no --auto): the dispatcher shows the report; lands nothing
./scripts/slice-finished.sh --stuck -m "<what is in the way>"  # the same, for red gates or a held lock
./scripts/slice-done.sh --hand-over "<what to do or decide>"  # not done: hold it for a person, with the reason
./scripts/slice-gates.sh                                   # the landing gates on this worktree, as the land will run them
./scripts/slice-gates.sh --keep-going                      # the same, past the first red gate: once before --stuck
./scripts/slice-on-base.sh -- <command>                    # the command at the slice's base, without its changes; result in .slice-baseline
./scripts/slice-refresh.sh                                 # after your own rebase: install and regenerate what the base brought
./scripts/format.sh                                        # the write half, by hand
./scripts/format.sh --check path/to/file                   # the same, writing nothing
./scripts/db-lock.sh claim                                 # before touching exclusiveLockPaths
./scripts/db-lock.sh status                                # who holds them, since when
./scripts/db-lock.sh release                               # give back a claim made by hand on the base branch
```

`format.sh` with named paths fails on one that does not exist and that git does not
know, and formats nothing. A named path that was deleted is skipped. `--check` runs
the same biome check without writing, and exits non-zero when it would change
something. A file biome could not write (under `--check`, could not read) fails the
run and is named, even when biome exits 0 and counts it as fixed, which it does
under a sandbox that denies writes to the checkout. `--help` prints the usage, an
unknown option exits 64, and `--` ends the options for a path that starts with `-`.

## Configuration reference

One file, `slice.config.ts`, generated by `init` and meant to be edited. It is
TypeScript rather than JSON because half of what makes these values correct is an
incident and JSON has nowhere to put that.

A run reads it once, at start, and says so in its preamble. An edit during a run is
said once, in the next round, with the command that applies it: stop the run when
nothing is landing and start it again. Until then the run keeps the gates it started
with, while `slice-land.sh` and the sessions' own `azelf gates` read the new file. The
config holds functions (gates, the tracker, the launcher), and half a reload is a state
nobody tests. To turn CI off for one run, use `azelf run --no-ci` rather than an edit.

```ts
import { type SliceConfig, exitCode, github } from "@chintonicc/azelf";

export default {
  tracker: github(),
  baseBranch: "main",
  branchPattern: "ticket/{n}",
  worktreeDir: "../{repo}-ticket-{n}",
  readyLabel: "ready-for-agent",
  exclusiveLockPaths: [],
  provisionCopy: [],
  gates: [exitCode(["bun", "run", "test"])],
  startPrompt: "Read .slice-ticket.md — it is your ticket, #{n}.",
} satisfies SliceConfig;
```

| field | type | meaning |
| --- | --- | --- |
| `baseBranch` | `string` | branch slices are cut from and land onto |
| `branchPattern` | `string` | branch template; must contain `{n}` and must round-trip |
| `worktreeDir` | `string` | worktree location relative to repo root; `{repo}` and `{n}` |
| `readyLabel` | `string` | issue label marking a ticket runnable. Taking it off during a run [pauses the ticket](#pausing-a-ticket) |
| `exclusiveLockPaths` | `string[]` | paths only one worktree may hold changes to; `[]` disables |
| `exclusiveLockLabel` | `string?` | tracker label on tickets that will touch `exclusiveLockPaths`; they are started one at a time. Needs `exclusiveLockPaths` |
| `humanLabel` | `string?` | tracker label on tickets only a person can do. They are never dispatched, even when named, and they hold their dependents until closed. `init` writes `ready-for-human` |
| `startCheck` | `string[]?` | a command that says whether a ticket may start, asked in the main checkout before the ticket gets its worktree. Exit 0 starts it; exit 1 lets it wait, with what the command printed as the reason. See [A check before a ticket starts](#a-check-before-a-ticket-starts) |
| `provisionCopy` | `string[]` | gitignored files copied into each new worktree. An untracked `slice.config.ts` belongs here only if sessions are to read it; the shims read it from the main checkout, so `./scripts/slice-gates.sh` and the DB lock work without. The shims and agent files `init` writes need not be listed: the prep copies those by its own list |
| `install` | `string[]?` | the command that installs a worktree's dependencies, after a prep and after a rebase that moved a manifest. Left out, the lockfile decides: `bun.lock` or `bun.lockb` → `bun install --frozen-lockfile`, `pnpm-lock.yaml` → `pnpm install --frozen-lockfile`, `yarn.lock` → `yarn install --frozen-lockfile`, `package-lock.json` → `npm ci`, a `package.json` with no lockfile → `bun install --frozen-lockfile` (writes none), no `package.json` → nothing. A prep over a worktree whose slice changed a `package.json` and not bun's lockfile yet runs the plain `bun install`, which updates it; a command set here is used as given, without that. A bun lockfile that does not match its `package.json` is found at the land, and on the base it holds new worktrees back ([more](#a-lockfile-that-does-not-match)). `[]` installs nothing |
| `installTimeoutMinutes` | `number?` | minutes the install step may take before it is stopped with its child processes. At the prep it is then tried once more, and a second timeout fails the prep; after a rebase one timeout parks the slice, and in `azelf on-base` it ends the command. An install that fails by itself is not tried again. Default 10, `0` is no limit; time the Mac slept does not count. With a limit the install has no terminal to ask on (an ssh passphrase) |
| `afterLand` | `string[]?` | a command run after every land, in the main checkout, under the land lock; a failure stops the landing. See [A check after every land](#a-check-after-every-land) |
| `afterLandCi` | `{ workflows: string[]; deadlineMinutes?: number }?` | GitHub Actions workflows whose run on the landed SHA is read after each land; a red one stops the landing. See [CI on the base after a land](#ci-on-the-base-after-a-land) |
| `refresh` | `{ when, run, name? }[]?` | steps run in the worktree after a rebase brought a change to a file matching `when`; what they change is committed on the branch. See [Refreshing after a rebase](#refreshing-after-a-rebase) |
| `reviewReadDirs` | `string[]?` | directories the spec reviewer may read besides the worktree, relative to the repo root or absolute; each must exist. For tickets whose facts live in another repo or a spec folder |
| `resolverCommands` | `string[]?` | command prefixes the conflict resolver may run (`"npm test"`, `".venv/bin/python -m pytest"`); each allows every command starting with it. Left out, it runs nothing and the gates judge its work. See [Letting an agent resolve a rebase conflict](#letting-an-agent-resolve-a-rebase-conflict) |
| `minFreeDiskGb` | `number?` | free GB kept where the worktrees go; nothing new is prepped below it. Default 10, `0` is off. Two worktrees and a gate run is a good size |
| `landGatesAtOnce` | `number?` | how many lands may run their gates at once on this machine, over all runs in all repos. One over the number is put off to the next round. Default 2, `0` is no limit. See [Landing suites at once, across repos](#landing-suites-at-once-across-repos) |
| `keepAwake` | `boolean?` | on macOS, `caffeinate -is` for the life of a run. Default on; `false` lets the Mac sleep. `-s` holds only on mains power, and a closed lid sleeps anyway; the run says when it is on battery |
| `quietAfterMinutes` | `number?` | minutes a running session may show no sign of work (a changed file, a commit, a write to its Claude Code transcript) before the run counts it as quiet, and a hold may stand before the run says it once more. Default 30, `0` is off |
| `ports` | `{ from, size? }?` | a block of TCP ports per slice, from `from` on, `size` (10) wide. See [Ports per slice](#ports-per-slice). Left out, no slice is given ports |
| `overlapIgnore` | `string[]?` | paths the overlap report skips; `*`, `**`, trailing `/` |
| `numberedIgnore` | `string[]?` | paths whose leading number is not a sequence, so two files under one number there are left alone. Same syntax. See [Two files, one number](#two-files-one-number) |
| `testOnBase` | `{ command, files? }?` | run a slice's new test files against the base before its review; off when left out. See below |
| `gates` | `Gate[]` | what a slice must pass before landing, in order |
| `tracker` | `Tracker` | where tickets and blocking edges live |
| `launcher` | `Launcher?` | how a prepped worktree becomes an open session (default `manual()`) |
| `agent` | `Agent?` | which agent runs sessions and reviews diffs (default `claude()`) |
| `effort` | `{ default, review? }?` | the effort level of sessions, reviews and the resolver: `low`, `medium`, `high`, `xhigh` or `max`. `review` is another one for reviews and the resolver. A label `effort:<level>` changes it for one ticket's sessions. Left out, nobody is passed a level. See [Effort per ticket](#effort-per-ticket) |
| `wrapCommand` | `string[]?` | command the agent runs inside; `[]` by default |
| `startPrompt` | `string` | opening instruction for a session; `{n}` is the ticket, `{parent}` the sentence naming `.slice-parent.md` when the worktree has one and nothing otherwise. A prompt without `{parent}` is told the no-spec case: see [Where tickets come from](#where-tickets-come-from) |
| `startPromptParent` | `string?` | what `{parent}` becomes when the worktree has a `.slice-parent.md`, in your own words or language; `{n}` is the ticket. Left out, azelf's English sentence; empty is refused |
| `tabTitle` | `function \| false?` | a slice tab's title; `#17 › #42 <title>` by default |

**`testOnBase`** is for tickets that ask for a failing test first. The reviewer has
no tools, so that criterion was accepted on the commit message's word. Set it to how
your runner takes a list of files:

```ts
testOnBase: { command: (files) => ["bunx", "vitest", "run", ...files] },
```

At land, after the gates and before the review (so only with `--auto` or
`--review`), the dispatcher makes a throwaway worktree at the commit the slice was
rebased onto, checks out the test files the slice added or changed into it, and runs
the command there for up to ten minutes. The run log says `new tests on base: fail
(expected for a fix)`, `pass`, or `skipped — <reason>`, and the spec review is shown
the command, whether it exited non-zero, and the last 40 lines of output.

- **It is evidence, not a gate.** An exit code cannot tell "the fix is missing" from
  "the checkout is broken", so the reviewer reads the output and judges. Nothing is
  parked on this result alone.
- **It costs one extra test run per land** that touches a test file.
- **The throwaway worktree is not installed.** It gets the slice worktree's
  top-level `node_modules` as a symlink and the `provisionCopy` files. A slice that
  changes a manifest or lockfile is skipped. If your runner does not start in such a
  checkout, the output will say so in every review: leave the key out.
- `files` overrides what counts as a test file (default `**/*.test.*` and
  `**/*.spec.*`), in the syntax of `overlapIgnore`.

Two of these have sharp edges worth stating:

- **`branchPattern` must round-trip.** `slice-done.sh` reads a branch name back into
  a ticket id, so the loader derives an extractor from this string and the tracker's
  id pattern. Changing it while branches exist orphans them — they no longer parse.
- **`worktreeDir` should stay outside the repo.** A worktree nested inside the
  checkout gets walked by biome, tsc and Metro, and then every gate judges every
  slice.

## The five seams

Each is a contract rather than a config string, because each one differs between
projects in *shape*, not just in the command it runs.

| seam | ships | contract |
| --- | --- | --- |
| [gates](#gates) | `exitCode`, `exitCodeOverFiles`, `baselineDiff`, `ciRuns` | every gate is READ-ONLY, enforced |
| [tracker](#tracker) | `github()` | five methods; its "done" must be its "closed" |
| [launcher](#launcher) | `manual()`, `warp()`, `tmux()` | `manual` is the default and a real answer |
| [agent](#agent) | `claude()`, `codex()`, `custom()` | an interactive session, and an optional headless review |
| [wrapCommand](#wrapcommand) | — | words prepended to the agent's command |

### Gates

Three shapes for checks that run on your machine, because gates differ in shape and
not only in argv. A fourth, `ciRuns`, waits for CI on GitHub: see
[CI as a gate](#ci-as-a-gate).

```ts
// 1. An exit code. Runs in the slice's worktree.
exitCode(["bun", "run", "test"], { hint: "the unit suite is red" })

// 2. An exit code over the changed-file list.
exitCodeOverFiles(["bunx", "biome", "check", "--no-errors-on-unmatched"],
  { hint: "run ./scripts/format.sh in the slice" })

// 3. A baseline difference, for a checker with pre-existing errors.
baselineDiff({
  cmd: ["bunx", "tsc", "--noEmit"],
  errorMatch: /error TS/,
  normalize: (line) => line.replace(/\(\d+,\d+\)/, ""),
})
```

`baselineDiff` exists because the obvious shortcut is wrong in both directions.
If your typechecker has a standing baseline of errors, a non-zero exit means
nothing, and "does the error name a file this slice touched?" fails twice over:
files in the baseline are also the files slices routinely edit, so a slice gets
blamed for errors already on the base branch; and it cannot see an error a slice
introduces in a file it did not edit, which is most of what a type change breaks.
So the gate runs the command twice — base checkout and slice — and fails only on
the multiset difference. A duplicate of an existing error counts as new.

`normalize` is what makes the comparison stable: inserting one line shifts every
error position below it, so `(line,col)` has to go before the sets are compared.

Every shape also takes `retries`, the number of times to re-run the gate after it
fails before the failure counts:

```ts
exitCode(["bun", "run", "test"], { retries: 1 })
```

It is for a test suite that is flaky under a wave's load. On consumer-a, at a load
average near 30, a 5-second test timeout parked three green slices whose changes
had nothing to do with the test that failed. It is off by default, because re-running a
deterministic gate (tsc, a linter) only doubles what a real failure costs. A slice
that passes on a retry still lands, but it is not hidden: the dispatcher prints
``⚠ `bun run test` failed, then passed on retry 1 — flaky under load`` on the spot,
and the end of the run lists every slice that landed that way.

Every shape also takes `when`, a list of path patterns. The gate runs only for a
slice whose diff changes a file that matches one of them, and always without it.
That is for a check that is expensive and judges one part of the tree, like a
native module's build:

```ts
exitCode(["bun", "run", "test:native"], {
  when: ["ios/**", "scripts/encode-verify.swift"],
})
```

The patterns read as they do for the overlap report: `*` within a directory, `**`
across them, and a trailing `/` for everything under a directory. A deleted file
counts as changed. A slice that touches none of them skips the gate, and says so:

```
  skipped `bun run test:native` — #142 touches none of ios/**, scripts/encode-verify.swift
  running 2 gate(s) for #142 (3 files): `bun run test`, `bunx tsc --noEmit` …
```

Every shape but `ciRuns` also takes `atCommit`. The gate then runs after each commit a
slice session makes with `session-commit.sh` too, so a red one is seen when it is made
and not at the end of the build:

```ts
exitCodeOverFiles(["./scripts/zone-check.sh"], { atCommit: true })
```

It is a warning. The commit stands and the script exits as the commit did; the land runs
the gate again, and that run is the verdict. It runs once the commit lock is released, so
other sessions' commits do not wait for it, and only in a slice worktree. The tree may
hold the session's next changes, so it is for a gate that is cheap and judges what was
committed, not files in progress. A red one prints after the commit:

```
✓ committed: 4e1c9a0 feat: refund a partial order
⚠ `./scripts/zone-check.sh` failed on the changed files
      src/billing/charge.ts is in a forbidden zone
  The commit stands. The land runs this gate too, and refuses the slice while it is red: fix it now, or say so with ./scripts/slice-finished.sh --stuck.
```

A config without an `atCommit` gate pays nothing for it. The config refuses `atCommit`
on a gate that is `landOnly` (`ciRuns`): that one judges a push.

Each gate gets a line as it ends, by hand and at a land: its name (the command it runs, or
the workflows it waits for), how long it took with its retries, and for a green one the
last line its command printed.

```
  running 2 gate(s) for #142 (3 files): `uv run pytest`, `uvx ruff check` …
    ✓ `uv run pytest` — 9m1s: 1423 passed in 541.20s
    ✓ `uvx ruff check` — 0.4s: All checks passed!
  output of the green gates: /…/shop-ticket-142/.slice-reviews/last-gates-green.log
```

The whole output of the green gates is in that file, each under its name, until the next
run overwrites it. So a number from the suite is a look and not a second run. A land
removes it with the worktree. Like every file azelf puts in a worktree, it is written only
where git ignores it. A gate of your own gets the same by returning what it printed:
`{ ok: true, output }`.

A red gate shows its last ten lines. When that is not all of it, the whole output goes to
`.slice-reviews/last-gate.log` in the worktree, and the red line names the file, so a runner
that prints the failure first and a long table after it costs a look and not a second run.

`azelf run --gates` and `azelf gates` print the same line. The reviews are told
which gates ran and passed and, separately, which were skipped, so a skipped build
is never read as a passed one. A scoped gate that does run holds the
[gate lock](#two-dispatchers-on-one-repo) while it runs, like any gate. The config
refuses `when: []` and a bare string: both would skip the gate for every slice.

#### CI as a gate

Some projects only move the base branch once CI is green on the exact SHA that lands.
The dispatcher gates locally and pushes the base right after, so CI has to run inside a
gate. `ciRuns` does that for GitHub Actions:

```ts
gates: [
  exitCode(["bun", "run", "test"]),
  ciRuns({ workflows: ["Tests", "Docker-Gate"] }),
],
```

- **Already green:** when every named workflow already succeeded on the slice's SHA, the
  gate passes without pushing anything. A retry with no new commit costs one call.
- **The push:** otherwise it pushes the SHA to a branch of its own,
  `azelf-ci/<branch>-<sha12>`, never to the slice's branch. Under `--auto` the base
  moves and the land rebases. A second push of the slice's branch would then be a force
  push, and a name per SHA never needs one. The branch is deleted at the end, green or
  red. The runs stay readable through `gh run list --commit <sha>`.
- **What decides:** only runs created after that push count, so an old red run on the
  same SHA does not fail a retry. The newest run of each workflow decides. All of them
  have to succeed.
- **The deadline:** 45 minutes by default (`deadlineMinutes`), with a look every 20
  seconds (`pollSeconds`). Past it, the gate is red. The message says which workflow was
  still running and which never started.
- **While it waits:** the dispatcher's log says the push, then each change in a
  workflow's state, not every look:

  ```
    running 2 gate(s) for #40 (3 files): `bun run test`, `CI: Tests, Docker-Gate` …
      ✓ `bun run test` — 41s: Duration  40.12s
      CI: pushed a1b2c3d as azelf-ci/ticket-40-a1b2c3d4e5f6 — waiting for `Tests`, `Docker-Gate`, at most 45 minutes
      CI: `Tests` running, `Docker-Gate` running (after 40s)
      CI: `Tests` running, `Docker-Gate` passed (after 1m20s)
  ```

  A gate of your own can say what it waits for the same way, through `ctx.log`.

What it needs:

- **A trigger:** the workflows have to run on a push to `azelf-ci/**`, or to any branch.
  A workflow that never starts runs the gate into its deadline.
- **`gh`**, signed in. The repository is origin's, read from its URL. If `gh` cannot list
  the runs before the push, the gate fails at once.

What it costs: the dispatcher waits inside the gate for as long as CI takes, and holds
the [gate lock](#two-dispatchers-on-one-repo) while it waits. It preps nothing and lands
nothing in that time. It holds no
[gate slot](#landing-suites-at-once-across-repos), so lands in other repos go on. Put `ciRuns` last, so a red local suite never pushes. Each land
then costs two CI runs, this one and the one the push to the base starts. To pay for
one, read the second instead: [`afterLandCi`](#ci-on-the-base-after-a-land).

It runs only at a land. `azelf gates` and `azelf run --gates` judge a worktree with
nothing pushed, so they skip it with a line saying so (``skipped `CI: Tests` — it
judges the pushed commit, and runs at the land``) and run the rest.

**A CI run that never started is not red.** When an account is out of Actions minutes,
every job ends after two seconds without a single step, and GitHub says why only in the
job's annotation. So a run that failed is asked whether any of its jobs ran a step. If
none did, the slice did not fail anything: it parks as `ci`, with GitHub's words.

```
  ✗ #40 did not land — CI: `Tests`, `Docker-Gate` did not start on b8f0fea — GitHub: "The job was not started because recent account payments have failed …"
     parked (non-interactive) — retried when its branch moves, or now with: azelf retry 40 once CI runs again; to land it without CI, stop this run and start it again with --no-ci
```

A `ci` park is not retried when the base moves, and the gate is not re-run on its
`retries`. A workflow that started and failed is red as before, even beside one that did
not start. When the run ends on such slices, it says they wait for CI and not for a fix,
and prints the same command with `--no-ci`.

**A run without CI:** `azelf run --no-ci …` skips every gate that waits for CI, for that
run only, and says so per slice (``skipped `CI: Tests` — --no-ci``). With
[`afterLandCi`](#ci-on-the-base-after-a-land) it reads no CI after the land either. The flag stays in the
command the run prints to pick it up again. What the CI checks that the local gates do
not, azelf cannot know. `covers` says it, and the run prints it in its preamble:

```ts
ciRuns({
  workflows: ["Tests", "Docker-Gate"],
  covers: "a clean install on Linux without .env, and the Docker image build",
}),
```

```
  CI: OFF (--no-ci) — `CI: Tests, Docker-Gate` does not run before a land. It also checks: a clean install on Linux without .env, and the Docker image build. Each land it would have judged is noted in .slice-reviews/landed-without-ci.md.
```

Each such land gets one line in `.slice-reviews/landed-without-ci.md` in the main
checkout, and the run's last lines name them:

```
- 2026-11-22 21:40 · #246 · main at 3e812a7 · not run: CI: Tests, Docker-Gate (--no-ci)
```

A slice the gate's `when` does not reach gets no line: skipping it was the configured
rule. A green CI run on a commit of the base branch covers every land that commit
contains, so one green run on its head after the last line covers them all:
`gh workflow run <workflow> --ref main`.

### Tracker

```ts
tracker: github()                          // reads the repo you are standing in
tracker: github({ cwd: "../planning" })    // read a different checkout's issues
tracker: github({ repos: { backend: "acme/api", frontend: "acme/app" } })
                                           // what your tickets call your other repos
```

`github()` shells out to `gh`. It needs a tracker whose *closing* an issue is what
clears a blocking edge, because that is how landing releases the next wave.
GitHub's native issue dependencies satisfy this. A tracker where "done" and
"closed" are different states needs its own implementation of the five-method
`Tracker` contract.

#### Epics are excluded from the plan

A ticket that other tickets name as their **parent** is a heading over work, not
work. azelf drops it from the plan and says so:

```
  ⚠ #17 excluded — named as Parent by #18 #19 #20 #21 (2 open)
     An epic closes when its children close; it is not a slice.
     Run it anyway with: azelf run 17
```

The children count wherever they are, open or closed, ready or not. They leave the
ready set as they land, and a parent that was only an epic while its children were
beside it would become an ordinary wave-1 ticket the moment the last one closed: a
session opened on the whole spec. A finished epic that still carries the label is
left out with what to do about it:

```
  ⚠ #80 excluded — its 3 children are all closed. Close it, or remove ready-for-agent.
     Run it anyway with: azelf run 80
```

Two sources, in that order of trust. If your tracker models hierarchy natively it
is asked (`children()`, implemented for GitHub sub-issues). Otherwise the ticket
body is read for a `## Parent` section naming an id; the optional `parentClaims()`
returns every ticket with such a section, closed ones included, in one call per
plan (GitHub answers it with an issue search).

A spec with the ready label and **no tickets under it yet** is not an epic by any
of this, and runs. Keep the label off specs.

The prose fallback is not a nicety. The case this was built for had four tickets
each declaring `## Parent — #17` while GitHub's sub-issue *and* dependency graphs
were completely empty — so the hierarchy was real, written down, and invisible to
every structured query. Without the fallback azelf would have opened five sessions:
one building the epic and four each building a quarter of it, all landing onto the
same base branch.

Parsing is section-scoped on purpose. A bare `#17` in a paragraph is a mention, not
a hierarchy — ticket bodies cross-reference each other constantly ("reads best
after #19"), and treating those as structure would exclude tickets that were only
giving context. Only ids under the heading count.

**A wave under one parent is `azelf run --parent <id>`.** The run's set is the ready
tickets under that ticket: its sub-issues, and the tickets whose `## Parent` section
names it. The parent itself is never one of them, and a child that is a parent itself
is left out as it is in a bare run. Unlike a bare run, the set is read again at the
top of every round:

```
[round 7] #250 joined — ready under #206 since the run started (wave 2)
  concurrency cap: 1 → 2, the widest wave now
```

A child labelled ready after the run started joins it, claimed and given its wave,
and without `--max` the cap grows with the tree. One that another dispatcher holds,
that is a parent itself, or that has a blocker only its body names is said once and
left out. One that loses the ready label before anything started on it is
[paused](#pausing-a-ticket). A resume command names `--parent` and no ids. A ticket that only says "Part of
#206" in its text is not under #206: azelf reads structure, not prose, so give it a
`## Parent` section or make it a sub-issue. `--parent` with ticket ids is refused
(exit 64): they are two answers to which tickets run.

A bare run does not read its set again. Picking up every ticket labelled after it
started would run tickets nobody planned for it; under `--parent` the parent is the
plan.

Explicit ids override all of it: `azelf run 17` runs #17. The plan then says what
you overrode, below the waves:

```
  ⚠ #17 is a parent (#18 #19 #20 #21, all closed) — running it as a slice because you named it
  ⚠ not labelled ready-for-agent: #2 #4 — running them because you named them
```

Except a person's ticket. With `humanLabel` set, a ticket carrying it is never given
to a session, named or not. It stays in the plan, marked `[waiting on a human]`, and
holds its dependents until someone closes it:

```
  ⚠ #99 is labelled ready-for-human — not starting it; #105 waits until it is closed
```

A run whose remaining work all waits on a person stops, rather than waiting days:

```
  nothing can advance — what is left waits on a human:
    #99  ready-for-human — blocks #105
  Close it when done, then pick the run up again:

    ./scripts/azelf run -y 99 105
```

A blocker outside the run's set is read again every round, so a ticket held by one
starts the round after a person, or another dispatcher, closes it.

#### Pausing a ticket

Removing the ready label pauses a ticket. To keep one back while a run is going, take
the label off; put it back and the run starts the ticket when its turn comes:

```
[round 4] #41 is paused — no longer labelled ready-for-agent, so it is not started until the label is back
[round 9] #41 is in the run again — labelled ready-for-agent
```

A paused ticket takes no slot, so the next ticket that can start does, and the tickets
it blocks stay blocked. The label is read again every round. It only matters before the
start: a slice that has a worktree goes on without it. A ticket you named that had no
label from the beginning is not paused either; it runs because you named it.

This is for one ticket. To keep back everything that has not started, use
[`azelf drain`](#azelf-drain-ticket---off) and leave the labels alone.

A run with nothing left but paused tickets, and tickets that wait on them, ends and
exits 1. Whatever ends a run, the paused tickets are listed with the command that
starts them. It names them, so it works without the label too. The other resume
commands leave them out:

```
── paused (1) ─────────────────────────────
  #41  no longer labelled ready-for-agent, not started — blocks #42

  To start it with the rest of this run, with the label or without it:

    ./scripts/azelf run -y 41 42
```

#### A check before a ticket starts

azelf knows labels, blockers and `humanLabel`. A condition of your own goes into
`startCheck`: a command that says whether a ticket may start. On consumer-b a ticket that
touches another person's files needs a line in an approvals file first. A gate checked that
at the end, so a ticket without the line was built halfway before anyone saw it.

```ts
startCheck: ["./scripts/may-start.sh"],
```

```sh
#!/usr/bin/env bash
# Every file under legal/ that the ticket names needs a line in approvals.txt.
missing=$(grep -oE 'legal/[A-Za-z0-9_./-]+[A-Za-z0-9]' | sort -u |
  while read -r file; do
    grep -qxF -- "$file" approvals.txt || echo "$file needs a line in approvals.txt"
  done)
[ -z "$missing" ] && exit 0
echo "$missing"
exit 1
```

- **What it gets:** the ticket's id in `SLICE_TICKET`, and on stdin the text the session
  would get as `.slice-ticket.md`: title, link, body and comments. It runs in the main
  checkout. It should only read, because several tickets can be asked about at once.
- **Exit 0:** the ticket may start.
- **Exit 1:** it waits, and what the command printed is the reason.
- **Anything else:** it waits too, and the run says that the check itself failed and how.
  That is another exit code, a command that cannot be started, or no answer within a
  minute, after which it is stopped with the processes it started. A broken check lets
  nothing through, and does not end the run at once (see below).

```
[round 1] #41 waits — startCheck: legal/terms.md needs a line in approvals.txt
[round 6] #41 is in the run again — startCheck lets it start
```

A ticket is asked about when it could start otherwise: not while it is blocked, paused or
a person's, or while the run drains, and not once it has a worktree. One that waits takes
no slot, so the next ticket that can start does, and the tickets it blocks stay blocked. It
is asked about again every round, and a line is printed only when the answer changes, so
keep the time of day out of the reason.

A run with nothing left but such tickets, and tickets they block, ends and exits 1, with the
reasons and the command that picks it up:

```
── waiting on startCheck (1) ─────────────────────
  #41  startCheck: legal/terms.md needs a line in approvals.txt — blocks #42

  To pick the run up again:

    ./scripts/azelf run -y 41 42
```

A check that failed gets time first, because one that reads something over the network can
fail for a moment. The run goes on and asks again every round, for 30 minutes after the
first failure (`SLICE_START_CHECK_OUTAGE_SECONDS` changes that). A yes or a no ends that
time, and when the Mac sleeps, the 30 minutes start again at the wake. They also start again
when something else held the ticket meanwhile, so that nobody asked about it. If there is
still no answer after them, and nothing else can go on, the run ends as above and says since
when the check has failed:

```
[round 1] #41 waits — startCheck itself failed: it exited 2
[round 1] 0 running · 1 blocked · 1 startCheck failing · 1 open — land one to advance

── waiting on startCheck (1) ─────────────────────
  #41  startCheck itself failed: it exited 2, and has failed since 02:14 — blocks #42
```

`--once` and `--plan` ask once and do not wait.

`azelf run --plan` asks about every open ticket that has no worktree, blocked ones too, and
lists the ones that would wait, so you can see to them before a night's run.

A session you start by hand (`./scripts/slice-session.sh <ticket>`) prints the reason and
goes on: you decided.

#### A claimed blocker stops the dispatch, and is never assumed

A body can name a blocker the tracker has no edge for. Two places are read: the ids
under a `## Blocked by` heading, and the rest of any sentence that says "blocked on"
or "blocked by" — "**Blocked on #2 and #3.** Do not start early". A negated phrase
and a plain mention ("reads best after #19") are not claims. A blocker that is
already closed is dropped.

A section that opens with "None" is empty, whatever it goes on to mention. A section
with list items (`- `, `* `, `+ `, `1. `, `1) `) is read through its items alone, so
a note under the list ("#97 and #98 landed already") is not a claim. An italic line
(`*#99 is close*`) is not an item. A section without one is read whole.

What is left is an open ticket the body says to wait for and the plan does not
wait for. The plan is still built from the tracker's edges, and says so:

```
  ✗ #82's body says it is blocked by #81 (in this run, wave 1). GitHub has no edge.
      read from: "- #81 — the storage policy"

not dispatching: the plan above would start a ticket beside its claimed blocker.
  record the edges:  azelf run --sync-edges -y
  or run as planned: azelf run --ignore-body-blockers -y
```

`--plan` prints the same and exits 0. A dispatch exits 1 before `proceed?`, with
`-y` as much as without.

azelf refuses rather than scheduling on the claim, because many of these are not
dependencies. "Blocked by #19" in a body very often means "read #19 first", and
promoting that to an edge would delay a slice by a whole wave for a reading order.
So it does not guess; it asks, once. After `--sync-edges` the tracker is right for
every later run, and `--ignore-body-blockers` is the answer "it is a reading order".

`azelf run --sync-edges` is the opt-in that records them. It lists every claimed
edge, asks once (`-y` confirms without a prompt, for a run with no terminal),
writes the confirmed ones through the tracker's optional
`addBlocker`, and then **stops** — the edges it just wrote are the input to the
plan, so anything printed after them would be the plan from before. Run it again to
see the new graph. A tracker whose adapter implements no `addBlocker` refuses
cleanly rather than crashing.

> **If you implement `addBlocker` for another tracker, read this.** GitHub's
> endpoint takes `issue_id` — the *internal database id*, not the issue number.
> Passing the number does not fail. It returns 201 and links whatever issue in all
> of GitHub happens to carry that id: probing it with `issue_id=19` on a repo whose
> #19 was the intended blocker produced a dependency on `sparklemotion/nokogiri#2`,
> a stranger's issue from 2008. Ids are global and the endpoint does not require
> the blocker to be in your repo, so a small number always resolves to *something*
> and never to the ticket you meant. `github()` resolves the number through the API
> before every write for exactly this reason.

#### A blocker in another repo is waited for

A project in two repos, say a backend and a frontend with a dispatcher each, has
tickets that cross: a frontend ticket that needs a backend endpoint. GitHub's
"Blocked by" takes an issue in another repo, and azelf reads it as that issue, under
GitHub's own name for it:

```
  wave 1  1 ticket  (runnable now)
      #3  the settings page  ← blocked by acme/api#140 (in another repo)
```

- **It is waited for, never run.** `acme/api#140` is not one of this repo's ids, so it
  is never in the run, never a branch and never closed here. Every round reads its
  state again. When the backend's dispatcher lands #140 and closes it, the frontend's
  dispatcher starts #3 in the round after, at most `--interval` later.
- **The round line says so** when nothing else can move, instead of "land one to
  advance", which no land here could do:

  ```
  [round 4] 0 running · 1 blocked · 1 open — waiting on another repo: acme/api#140
  ```

  The run does not end on its own while it waits. Ctrl-C ends it, with the usual ending.
- **A body names it the same way.** `acme/api#140` under `## Blocked by` is a claim on
  that issue, never on this repo's #140, and the edge satisfies it. A claim without
  an edge stops the dispatch, as above. `--sync-edges` writes that edge too, on this
  repo's ticket, the same as GitHub's "Blocked by" would.
- **Or by the name you gave the repo.** See below.
- **A cycle across the two repos waits forever.** Each dispatcher sees only its own
  graph, so neither can see the cycle.

#### A ticket another repo waits for goes first

The same edge, seen from the other side. The backend's dispatcher asks GitHub which
tickets each of its own blocks. One that an open ticket in another repo waits for goes to
the front of the run, and its open blockers in the run go before it, however deep. The
plan says so below the waves, under `--plan` too:

```
  #140 goes first, after #138, which blocks it — acme/app#3 in another repo waits for it
```

On consumer-b nothing did that: the backend run took five other tickets first, and the app
run, with 13 tickets behind the one that waited, stood still for three hours.

- **Only the order changes.** The waves are the same, nothing starts that could not start
  before, and slices that have a worktree still get the free slots first. Several such
  tickets keep their order among themselves, however many tickets wait for each.
- **Named ids too.** `azelf run 43 12` starts 43 first, unless another repo waits for 12.
- **[`azelf first`](#azelf-first-ticket) wins** for as long as the run goes.
- **It is asked once**, when the plan is read, and for a child that joins under `--parent`:
  one call per open ticket. An edge made later counts from the next run on; until then
  there is `azelf first`.
- **No answer changes nothing.** The run names the tickets it could not ask about, once,
  and they keep their place.

A tracker of your own does the same with the optional `blocking(id)`.

#### "Backend #281" is the other repo's ticket, once you name the repo

People in such a project write "Backend #281", not `acme/api#281`. azelf cannot know
what "Backend" is, so by default it reads that as this repo's own #281: a ticket that
does not exist, or an unrelated one. Name the repos and it reads the right one:

```ts
tracker: github({ repos: { backend: "acme/api", frontend: "acme/app" } })
```

- `Backend #281` and `backend#281`, in any case, are then `acme/api#281`.
- The name must be a whole word directly before the number. "mybackend #5",
  "my-backend #5" and "Backend ticket #5" are this repo's #5, and so is a plain `#5`
  beside a named one: in "Backend #281 and #282", #282 is this repo's.
- A name for the repo itself gives its plain id, so both repos can use the same list.
- It holds wherever azelf reads a ticket's text: a blocker (`## Blocked by`, "blocked
  by Backend #281"), a `## Parent`, and the tickets in `.slice-refs.md`.

A tracker of your own does the same with the optional `idAfter(before, id)`.

#### A landed ticket carries the session's report

Under `--auto` nobody reads a session's tab, and it closes at the land. So a session
marks itself done with its report, and `slice-land.sh` puts that into the comment that
closes the ticket, under `## Report`, after the lines that say what landed:

```sh
./scripts/slice-done.sh -F - <<'EOF'
Built the export. Checked it with 10,000 rows: 1.2 s, was 9 s.
Still to do by a person: open the file on a phone.
EOF
```

`-m "<text>"` and `-F <file>` work too. The report is optional, and what is used
without one of these flags is, in this order:

- the report in `.slice-finished`, so releasing a slice that finished with
  `slice-finished.sh` keeps what it said. A `--stuck` report is not used;
- the report of an earlier `slice-done.sh` of the same session.

**A slice that goes back to a session keeps what the earlier ones reported**, whether the
run sent it back, `azelf relaunch` did, or a person started a new session. The comment
then has all of them, oldest first, each under the commit its session finished at:

```
## Report

### From the session that finished at `3f2a1c0`, before the slice went back

Built the export. Still to do by a person: rotate the key.

### From the session that finished at `9b1d44e`

Removed the stale list entry.
```

A bare `slice-done.sh` in the new session adds nothing and loses nothing. The new session
finds the earlier reports in `.slice-reviews/earlier-reports.md`, which its start prompt
and `.slice-ticket.md` name. They are stored in the worktree's git dir (`azelf-reports`),
so they outlast a restart of the dispatcher and go with the worktree.

A report that would take the comment over GitHub's limit of 65,536 characters is cut,
and a line above it says so. Of several, the longest are cut first. A report never fails a land: one that cannot be read is
left out, with a warning.

#### A landed ticket carries its leftover checks

Closing a ticket already posts a comment. It used to be one fixed sentence; it now
also carries the **unticked checkboxes the slice added**, read from its diff:

```
Landed on master via slice-land.sh.

Still to check by hand — boxes this slice added and left unticked:

- [ ] A and B in the same group, both on the new path — B's device renders it
- [ ] Settings → language → deutsch, repeat: the chip reads "für <group>"
```

This exists because a landed session closes its own tab, and everything the agent
said in that tab goes with it. Most of that is
recoverable from the diff — but not the checks a human still has to run, on a
device, with two accounts, in a language nobody on the team reads. That is real
work handed back to you, and it was arriving as scrollback in a window that closes.

Three things make it cheap rather than clever:

- **The durable half was already committed.** Agents write those checks into the
  repo as markdown checkboxes, so this reads what is in the diff instead of
  inventing a channel. No new convention, no model call, nothing to configure.
- **`- [x]` is left alone.** A box the slice ticked on its way past is not
  outstanding. Both `-` and `*` bullets count.
- **A moved box is not a new one.** A diff shows a moved line as added in one
  place and removed in another, so a slice that moved another ticket's journey into
  its section used to carry that ticket's checks into its own close comment. An
  unticked box the diff removes cancels one it adds with the same text (whitespace
  trimmed), so only what the slice added is left. A second copy of an existing box
  is still listed once, and a box whose text the slice rewrote counts as added.
- **It is read before the fast-forward**, because afterwards there is nothing to
  read: `base...branch` is empty by definition once the branch has landed, and the
  cleanup deletes the branch outright.

Long lists are capped at 20 with a count of the rest, and a slice whose diff has no
checkboxes gets the plain sentence exactly as before.

### Launcher

**azelf is not Warp-only.** It runs in any terminal, on any platform. The launcher
decides one narrow thing — whether azelf *opens the terminal windows for you*, or
prints the commands for you to open yourself. Everything else (planning, prepping
worktrees, gates, landing, escalation) is identical either way.

| your terminal | what to set | what happens |
| --- | --- | --- |
| anything at all | `manual()` — **the default** | prints one ready-to-paste command per slice |
| Warp | `warp()` | opens a tab per slice in the current window |
| any, with tmux | `tmux()` | a tmux session per slice — *never run end to end, see gaps* |

If you leave `launcher` out of your config entirely you get `manual()`, and azelf
works. `warp()` is an optimisation for one terminal, not a requirement.

```ts
launcher: manual()   // print one command per slice for you to paste — the default
launcher: warp()     // Warp: tabs in the current window, or a new window
launcher: tmux()     // a tmux session per slice
```

`manual()` is the default and a real answer, not a fallback: it works in every
terminal and shows you exactly what would run.

`warp()` exists because Warp's `warp://action/new_tab` URI opens a tab in the
current window but cannot carry a command. So the dispatcher leaves a one-shot
marker in the prepped worktree and the shell autostart block picks it up on shell
start. That is what `azelf init --hook` installs, and why the launcher contract
carries a `starts: "command" | "marker"` field — `slice-session.sh` parks its flags
for the hook only when the launcher starts sessions that way.

#### A landed slice closes its own tab

Once a slice has landed, its tab sits in a directory that no longer exists, and there
is nothing left in it to read: under `--auto` nobody was reading it, and without
`--auto` you read the report and ran `slice-done.sh` there before the land. So
`slice-session.sh` exits **86** when its worktree was landed and removed, in either
mode, and the autostart hook ends the shell on that status, which is what the terminal
closes the tab on. Under `--auto` it also exits 86 when the agent exits cleanly, since
the land follows on its own. Under `tmux()` the pane's command has ended anyway; under
`manual()` you get 86 at your own prompt with a line saying why.

**What keeps a tab open.** An agent that exited non-zero (no API key, a wrapper that
blocked the network, an interrupted run) leaves its worktree in place, and its tab
stays: that is the one case where the tab holds the only copy of what went wrong, and a
tab that vanished on failure would turn a legible error into a slice that silently
never started. Without `--auto`, quitting the agent yourself keeps the tab too, because
the report is on screen and the slice may not be released yet. A parked land keeps its
worktree, so it keeps its tab.

**When the agent does not exit, and it often does not.** Exit 86 needs the agent
process to end, and a Claude session that has finished its work commonly sits at
its REPL instead. On one three-slice `--auto` wave, none of the three exited: all
three ran `slice-done.sh`, all three landed, and all three tabs were still open an
hour later, rooted in worktrees that had been deleted underneath them. So
`slice-land.sh` names the still-running session by pid when it removes its
directory —

```
✓ removed worktree /…/consumer-a-ticket-18
⚠️  the session for #18 is still running (pid 53049),
    and the directory it is sitting in has just been removed.
    It finished and marked itself done; it just never left its REPL.
    Nothing is lost — close that tab.
```

— and the dispatcher does not leave it there. It lands with `slice-land.sh
--end-session`, in every mode, which, once the worktree is removed, ends the agent of
a session that declared itself done; `slice-session.sh` sees its worktree gone and
exits 86, and the tab closes. Without `--auto` the declaration is you running
`slice-done.sh`, so the report has been read, and the agent keeps its own history.
A land by hand never ends a session, and a session that never declared done is never
ended: its tab may hold the only explanation.

**When the session had already returned to the shell.** Quit the agent, run
`slice-done.sh` at the prompt, and the session is over before the land: nothing is
left running that the land could end. Under zsh the hook (`v5`) watches for this. After
any status but 86 it says

```
── this tab closes by itself once the slice lands — cd out of it to keep it ─
```

and sets `TMOUT=15` with a `TRAPALRM` that exits the shell once it is idle at its
prompt, still in the slice's directory, and that directory is gone. zsh runs the trap
only while the shell waits for input, never during a command, and Warp lets it fire
and closes the tab on the exit. A shell that `cd`ed elsewhere, or has a job running,
is left alone, and the watch is not set at all if your shell already has a `TMOUT` or
a `TRAPALRM` (some prompt themes keep a clock with them). bash gets none of this: its
`TMOUT` logs the shell out whatever it is doing, and it has no idle trap.

Under Warp the hook starts the session only once Warp has bootstrapped the shell,
at the first prompt, instead of inside your rc file. An exit before the bootstrap
is, to Warp, a shell that crashed while starting: it keeps the tab and says "Shell
process exited prematurely". That was `v3`'s behaviour and the reason its tabs
never closed; `v4` fixes it, and `v5` adds the idle watch. If your rc file carries an
older block, `azelf init` says so and `azelf init --hook` replaces it. A tab opened
under an older block keeps its behaviour.

#### A slice's tab is named after its ticket

Every slice tab used to read "Claude Code", so a wave of five was five identical
tabs. `slice-session.sh` now titles the tab just before the agent starts —

```
#30 Filter pills on the feed · #22 home becomes a feed
```

— the ticket and its title, then the parent (the spec it hangs under, from its
`## Parent` section) when it names one, its title shortened: a leading `Spec:` goes,
and so does everything from the first `:`, `—` or `,`. The ticket comes first
because a tab shows about twenty characters; slices of one spec share a parent, so
a parent-first title made them identical again. Widen the tab bar to read the spec.
It is an ordinary terminal title (OSC 2),
so Warp, iTerm, Terminal.app and tmux all show it, and a tab you renamed by hand
keeps your name. Claude Code retitles the tab itself as it works, so the session
also sets `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` for the agent: you trade its
running summary for a fixed ticket name. To change the text, or keep Claude's:

```ts
tabTitle: ({ ref, title }) => `${ref} ${title}`,
tabTitle: ({ ref, title, parentTitle }) => `${parentTitle ?? ""} › ${ref} ${title}`,
tabTitle: false,
```

Control characters in a tracker title are stripped before it reaches the terminal,
and a tracker that cannot answer costs the tab its name, never the session.

### Agent

```ts
agent: claude()                                    // the default
agent: codex({ sessionFlags: ["--full-auto"] })
agent: custom({ name: "aider", sessionCommand: ["aider", "--message"] })
```

| constructor | options |
| --- | --- |
| `claude` | `bin`, `sessionFlags`, `which` |
| `codex` | `bin`, `sessionFlags`, `headless`, `which` |
| `custom` | `name`, `sessionCommand`, `review`, `resolve`, `effort`, `which` |

An agent has three capabilities and they are not the same one. A **session** is
interactive: a terminal, an opening instruction, running until it is done. A
**review** is headless: one prompt in, text out, bounded time, used to check a diff
against its ticket before landing. A **resolve** is headless *with tools*: it edits
the conflicted files inside one slice's worktree while a rebase is stopped, and it is
the only one of the three that writes. It never runs git; the dispatcher stages its
files and continues the rebase.

Review and resolve are kept apart on purpose. A reviewer that can edit the tree is a
reviewer that can make its own findings go away — so the review argv carries no write
permission, and `claude()` spends `--permission-mode acceptEdits` only on the
resolver. The resolver may also run what `resolverCommands` names, and nothing else:
`claude()` turns each prefix into `--allowedTools "Bash(<prefix>:*)"`. A `custom()`
agent's `resolve(prompt, { commands })` and `review(prompt, { readDirs })` get the
same lists and may ignore them.

The spec reviewer reads the worktree, and `reviewReadDirs` widens that: for `claude()`
each directory is an `--add-dir`, and the spec review's prompt names them and says what
is found there counts as checked. On consumer-b a ticket that placed half its facts in
the backend repo got `UNVERIFIED:` for all of it, and a person compared field names by
hand. The standards and plan reviews are about this repo and are not widened.

Such a directory is usually someone's checkout, and only that repo's own runs move it. So
before each spec review it is fetched. A checkout that has origin's head is read as it is;
one behind is left alone, and the reviewer reads an export of origin's head from a temp
directory, removed when the run ends. The prompt says which commit it is reading. If the
fetch or the export fails, the checkout is used as it is and the prompt says it may be
behind. A directory outside git, or with no origin, is simply read.

The spec and standards reviews run at the same time, each with its own limit, through one
blocking call to `scripts/slice-par.ts`. Neither reads the other's answer, and the report
keeps its order. If one cannot run, the other's report still stands: a standards review that
does not return is skipped, and a spec review that does not return parks the slice as before.

Each review gets ten minutes, not counting time the Mac slept. One that failed or ran out of
time, and had a sleep of five seconds or more while it ran, is run again once, because its
request was probably cut:

```
  ⚠ the spec review gave no answer (timed out after 600 s), and this Mac was asleep, or this run was stopped, for about 47 min while it ran
  running it again, once: spec …
```

If the second try fails too, that is the answer, and the slice is parked.

An agent can have the first without the others. `codex()` declares no headless mode
unless you pass `headless: true`, because its non-interactive invocation has not been
run against these review prompts — and a review that returns prose with no parseable
`VERDICT:` line is read as BLOCK, which stalls every land. Skipping the review loudly
is the honest failure: the dispatcher says so on the run and lands on the gates alone.

`codex()` declares no resolver at all, and `headless: true` does not grant one: which
flag makes `codex exec` write without stopping to ask has not been run here against a
real conflicted worktree, and an unverified resolver fails worse than an unverified
reviewer — with a half-rebased worktree rather than a missing paragraph. `custom({
resolve })` is the escape hatch once you have verified it. No resolver simply means
the `[a]` option below is never offered.

A missing agent binary is fatal **before** anything is prepped. The alternative is N
worktrees each opening a terminal that prints "command not found", which reads as
"the sessions never came up" and sends you looking at the launcher.

#### Effort per ticket

```ts
effort: { default: "high" }
```

Without this, every session runs at the level your own settings or `sessionFlags` give it,
a typo in the docs like a new tax rule. With it, sessions, reviews and the resolver are
started at `default`, and a label on the ticket changes the level of its sessions:
`effort:low`, `effort:medium`, `effort:high`, `effort:xhigh`, `effort:max`. Of two such
labels the higher one counts. One that names no level counts for nothing. The run says so
in both cases, and `--plan` shows the level of each ticket that has a label:

```
      #41  Reword the empty state  [effort low]
…
  #41 runs at effort low (label)
```

- **After a BLOCK, one level up.** A slice that goes back to a session with a review's
  finding, by `azelf relaunch` or because its ticket was edited, gets `medium` after `low`,
  `high` after `medium` and `xhigh` after `high`. There it ends, and `max` stays `max`. A
  label's level is raised too: it was a guess about the ticket, and the BLOCK is a fact.
- **Otherwise the level stays.** A session started again after a crash, an API error, a wait
  for the DB lock or red gates gets the level the last one had. It is kept with the
  worktree, so another dispatcher knows it, and a label changed after the first start does
  nothing.
- **Reviews and the resolver never get the ticket's level.** They catch what a lower one
  lets through. They run at `default`, or at a level of their own:
  `effort: { default: "high", review: "xhigh" }`. Before you set `effort`, look at what they
  run at now: without it azelf passes them no level, so they take the one in your own
  settings, also where `sessionFlags` gives the sessions another.
- **A session you start yourself** with `./scripts/slice-session.sh 41` gets the kept level,
  or the ticket's label. `--effort <level>` sets another for that session.

The agent says how a level becomes flags, with `effort(level)`. `claude()` returns
`--effort <level>`; for a `custom()` agent you write it, and its `review` and `resolve` get
the level as `effort` in their options. `codex()` has none, and `effort` in the config is
refused with an agent that has none, as it is beside an `--effort` in `sessionFlags`: take
that one out. When `CLAUDE_CODE_EFFORT_LEVEL` is set where the run starts, Claude Code
takes it over the flag, and the run warns about it.

**The record.** Each slice that lands or parks is one line in `.slice-reviews/effort.tsv` of
the main checkout, so you can see whether a lower level saved anything or only came back
more often. A slice that parks and lands later has one line, the last.

| column | |
| --- | --- |
| `date`, `ticket`, `outcome` | the day it landed or parked, and `landed` or `parked` |
| `first_level`, `last_level` | the level of its first session, and of its last |
| `from` | where the first level came from: `default` or `label` |
| `sent_back` | how many BLOCKs of a review sent it back to a session; red gates do not count |
| `minutes` | from the start of its first session |
| `session_output_tokens`, `session_input_tokens` | what its sessions used, their subagents included |
| `review_output_tokens`, `review_input_tokens` | the same for its reviews |

Input is what was read newly, without what came from the cache. The numbers come from Claude
Code's transcripts. Where there is none, or one that cannot be read, the column is empty and
the land goes on. The resolver's tokens are in neither column, and a slice you land by hand
with `slice-land.sh` gets no line.

### wrapCommand

Words prepended to the agent's command, so the launch becomes
`<wrap…> <agent…> "<opening prompt>"`.

```ts
wrapCommand: ["srt", "--settings", ".sandbox.json"]
wrapCommand: ["firejail", "--profile=slice.profile"]
wrapCommand: ["docker", "run", "--rm", "-it", "-v", "$PWD:/w", "img"]
```

See [Sandboxing](#sandboxing) for why this is a seam and not a policy.

## Where tickets come from

**The repo you are standing in.** Always, and there is nothing to configure.

`github()` runs `gh` with its working directory set to yours, and `gh` resolves
`{owner}/{repo}` from the git remote there. Run `azelf run` in your app and you get
your app's issues; run it in a different repo and you get that repo's. The package
carries no repo name, and azelf's own config names `github()` exactly like yours
does — which is the only reason running it inside azelf reads azelf's issues.

Ticket text is then **pulled into the worktree**, not left behind a network call.
Before a session launches, `slice-session.sh` fetches the issue body and writes it to
`.slice-ticket.md` in the prepped worktree. The session reads a local file. This
matters more than it looks: `gh` is the first thing a restrictive `wrapCommand`
breaks, and a slice that cannot read its own ticket is the whole tool defeated at
step one.

**The parent spec travels with it.** When the ticket's body names a parent under
`## Parent`, that ticket's title and body are written to `.slice-parent.md` beside
it, and pasted into the spec review as `PARENT SPEC`. The reviewer can read files in
the worktree it runs in, but it is refused anything that needs an approval, `gh`
included: it cannot fetch the parent, and without it a slice that follows the parent
against its own ticket's wording was read as wrong. The review is told that the ticket
says what the slice does, that the parent decides where the two disagree (reported as
"ticket and parent disagree", never a BLOCK), and that a requirement only the parent
states is another slice's. The parent gets up to 60 000 characters of the prompt. A
longer one is cut, and the cut says the whole text is in `.slice-parent.md`, when the
worktree has one.

This works through the `## Parent` convention. `Tracker` has `children(id)` and no
child-to-parent call, so a parent recorded only in the tracker's own hierarchy is
known to the review when this run's plan found it as a parent, and to the worktree
file not at all. `.slice-parent.md` is written only where git ignores it: re-run
`azelf init` once after upgrading, which adds the pattern to `.git/info/exclude`.

**The prompt says whether there is one.** A `startPrompt` written for the usual case
("read the parent spec") sent sessions in a worktree with no `.slice-parent.md`
looking for the spec, and they stopped there. So `slice-session.sh` tells a session
which case it is in. `{parent}` in the prompt is where that goes: it becomes a
sentence naming `.slice-parent.md` when the worktree has one, and nothing (with the
space before it) when the ticket hangs under no spec. A prompt without `{parent}` is
left as written when there is a parent, and gets one sentence appended when there
is none: "This ticket hangs under no spec: there is no .slice-parent.md in this
worktree, and nothing takes precedence over .slice-ticket.md." The relaunch and
self-land sentences come after it either way.

**The parent sentence in your own words.** `{parent}`'s sentence is English and fixed
unless you set `startPromptParent`. Set it when you want to say more than azelf does
("read it, then the sources it names") or say it in your prompt's language:

```ts
startPrompt: "Lies .slice-ticket.md — dein Ticket #{n}. {parent} Dann CLAUDE.md.",
startPromptParent:
  "Das Rahmen-Ticket steht in .slice-parent.md: lies es danach; es geht diesem Prompt vor.",
```

Do not name `.slice-parent.md` in `startPrompt` itself. A ticket without a parent
gets that prompt as written and is then told there is no such file, so it receives
both. consumer-b's prompt did that. The run's preamble warns when `startPrompt`
names the file without `{parent}`, and when `startPromptParent` is set but
`startPrompt` has no `{parent}` to put it in.

**A ticket's comments are part of it.** A session cannot fetch issues, so `.slice-ticket.md`
ends with the ticket's comments, oldest first, and the spec review reads the same text. A new
comment counts as an edit of the ticket. It needs the tracker's optional `thread(id)`, which
`github()` has; without it the ticket is its body.

**What a ticket names is there too.** A ticket can put deciding facts in a comment on another
one. `.slice-refs.md` holds every other ticket its body or comments name (`#7`,
`other/repo#8`, and `Backend #8` once [`repos` names that repo](#backend-281-is-the-other-repos-ticket-once-you-name-the-repo)),
with their comments, except its parent, at most 30 tickets and 256 KB. It is rewritten on
every prep and read only when the ticket points at it, so over-fetching costs a few tracker
calls and no context. The start prompt and the spec review name it only when it exists. A
requirement only those tickets state is not this slice's. Like `.slice-parent.md`, it needs a
pattern `azelf init` adds to `.git/info/exclude`.

## The exclusive lock

Some paths cannot safely be edited by two slices at once — database migrations
against a single shared instance being the canonical case.

```ts
exclusiveLockPaths: ["db/migrations"]
```

Only one worktree may hold changes to these at a time, and the lock is a claim,
not an inference: a slice runs `db-lock.sh claim` before it touches them, an atomic
`mkdir` in the shared git dir that exactly one claimer wins. `session-commit.sh`
refuses a commit under those paths without the claim, `slice-land.sh` releases it
once the change is on the base branch, and a slice refused at `claim` ends its turn and
is parked by the dispatcher until the lock frees. The only override is the operator's,
`db-lock.sh transfer <ticket> --reason "…"` from the main checkout, and it is logged
in `.git/azelf-db.log`. A worktree found dirty under those paths with no claim is
named as having skipped the protocol.

**On the base branch no land ends a claim.** A commit there that touches these paths
takes the lock for itself and gives it back when it is over: once the commit exists,
and also when it is aborted or fails. A claim you took by hand in the main checkout,
with `db-lock.sh claim`, stays until you run `db-lock.sh release` there. Commits do not
end it, because you may have more to apply; each one that touches these paths says the
lock is still held, and since when. While the base branch holds the lock,
`db-lock.sh status` and a refused claim say for how long, and that no land will release it.

**A slice refused at `claim` is started again when the lock frees.** It commits what
needs no lock and ends its turn. An agent in a REPL cannot end its own process, so its
session stays open, and on consumer-a one waited twelve hours on a lock that had been
free since the evening. Under `--auto` the dispatcher now ends that session itself,
once the lock is free and the worktree has not changed for two rounds:

```
  #129: the DB lock is free — ending its session, which has waited on it since 15:09, to start it again
    ended the agent in that tab — the session exits and the tab closes.
```

The tab closes, and the next round starts the slice again in the same worktree, told
to continue from its commits. The session of a [held](#fixing-a-slice-by-hand-while-the-dispatcher-runs)
slice is left alone until the release. Without `--auto` a person reads that tab, so the
dispatcher only says, once, that the lock it waits on is free. It does the same under
`--auto` for a session that handed its slice over and was answered since: the answer is
only in that session, so tell it in its tab to go on.

The new session waits for nothing while it is still starting, however long its install
takes. It is not ended for the lock, takes its slot, and is counted as running, also when
another slice has claimed the lock in the meantime.

**While the lock is held, a waiting session takes no slot**, with `--auto` and without,
once its worktree has not changed for two rounds. Before that it may still be committing
the part that needs no lock. If it kept its slot, the lock's holder, sent back to a session
after a failed land, could find every slot taken by slices that wait for that very land.
Tickets that need no lock can start in the meantime. The round line counts such a slice as
`N waiting for the lock`, not as running.

The claim makes the collision safe; a label keeps it from being scheduled at all.

```ts
exclusiveLockLabel: "db"
```

A ticket carrying that label is known to need the lock, so the dispatcher starts
labelled tickets one at a time: while one has a worktree and has not landed, the
others wait, and the plan marks them `[db]` and counts them as one slot in the widest
wave. A ticket that is parked because [no session came up](#a-session-that-never-comes-up),
or because its sessions [left without finishing](#a-session-that-leaves-without-finishing) or
[crashed](#troubleshooting), gives that turn to the next one, as long as there is no commit
in its worktree and nothing uncommitted. One with work in it keeps it. Without the label, two
such tickets in one wave both open a session, and one of them is refused at `claim` and exits having done nothing.

**Set this to `[]` and the lock becomes a no-op, which is right almost everywhere.**
It earns its place only when you have one live shared resource with no
point-in-time recovery, so that two concurrent migrations mean two agents mutating
production. That is the exception, not the pattern.

## When two slices touch the same file

While a run is polling, the dispatcher compares what each open slice has committed
and says so when more than one of them has changed the same file — in two blocks,
because it asks git which pairs will conflict:

```
  ⚠ slices will conflict at the land
     #89 #109  tests/test_owner_id_inventory.py
     The second of each pair to land meets this at its rebase: the resolver,
     or a park. Settle it while both are open — say which change stands.

  ⚠ slices are editing the same files
     #18 #20  app/category/[id].tsx
     #19✓ #21  lib/categoryWindow.ts  tests/lib/categoryWindow.test.ts
     These merge cleanly onto each other and may still disagree — worth a
     look while both are open.
     Uncommitted work is not visible here.
     ✓ = already landed, so the open one has to rebase over it.
```

The first block is `git merge-tree --write-tree` on each pair (both branches, or the
base branch against the open one once the other has landed), one call per pair per
commit, and it lists the files git names as conflicted. It needs git 2.38; an older
git is said once and the report names shared files only. Where git cannot say for a
pair (a ref it cannot merge), the report names the pair instead of calling it clean,
and git is asked again the next round. The report used to claim
that clashing edits "are already caught" by the land's rebase. They are — an hour
later, with the slice parked. On consumer-b two slices each raised one inventory
total by one, and the report had called that a clean pair.

A landed slice stays in the report only for the slices that were open when it
landed. One started afterwards is cut on top of it and has nothing to rebase over,
so the pair is not printed.

**The warning is not the only thing that happens.** When a slice lands on files an
open slice has also changed, the dispatcher appends what landed to
`.slice-landed.md` in the open slice's worktree (`noted in #21's worktree:
.slice-landed.md`), and the `slice` skill tells a session to read it before it
finishes. Each entry also says what `git merge-tree` says of that slice's rebase
onto the base now: a section `Rebasing now conflicts` naming the files, and the
log line adds `(rebase conflicts in …)`, or one line that it goes through cleanly.
The session is told to rebase at once on a conflict, since it knows its own change
better than the resolver at the land does. Only committed work is checked, and a
git older than 2.38 adds neither. The note can arrive after the session has looked, so
`slice-done.sh` asks git the same question, against the newer of the local base and
`origin/<base>`: on a conflict it marks nothing, lists the files and says to rebase, then
to run [`slice-refresh.sh`](#azelf-refresh-ticket) before the gates.
`slice-done.sh --leave-conflict` marks the slice done anyway, for a session that
cannot resolve it. A git that cannot answer refuses nothing. And when that open slice comes to land, with review on, its spec review
is shown the landed slice's commit subjects and its diff in the shared files, under
`LANDED WHILE THIS SLICE WAS OPEN`, with one more kind of finding: something the
landed work set up for this slice to join, extend or respect, that its diff does
not. That is a BLOCK under the same rule as any other spec failure. It exists
because of a pair that both applied cleanly: one landed a guard whose comment said
its sibling joins it, and the sibling, written on the older base, never did.

**This is warn-only.** Landing rebases the slice onto the base branch, so a pair
that conflicts is still handled there — by the resolver, or a park with the reason
on screen; the first block only says it earlier, while someone can decide which
change stands. The second block is the pair that both apply cleanly and still
disagree — two agents restyling the same component, or adding the same helper twice
under different names. A rebase is happy with that; a reviewer six commits later is
not, and no tool can see it.

Three properties worth knowing:

- **It cannot run at plan time.** Nothing knows which files a ticket will touch
  before its agent writes the code — the ticket names an outcome, not a file list.
  Once a slice has commits the question is a `git diff --name-only`, and that is
  why the check lives in the poll loop.
- **Uncommitted work is invisible.** Silence means "no overlap in what has been
  committed", never "no overlap". A slice that has been running for twenty minutes
  without a commit contributes nothing to the report.
- **It prints once per change, not once per round.** A warning reprinted every 30
  seconds teaches you to skip it by the third time.
- **A landed slice stays in the report.** Its files are kept for the rest of the
  run and marked `✓`. This was originally the other way round — a landed slice
  dropped out for free, because `base...branch` is empty once it has landed — and
  that was exactly backwards. A land is what MOVES the base branch, which is what
  forces every open slice to rebase over the landed files. In `consumer-a`'s first
  wave the report named `#19 #20 app/CreateCategory.tsx`, `#20` landed, the line
  vanished, and the very next thing that happened was `#19` failing to rebase onto
  that file. The report went quiet at the moment it became useful. A group whose
  members have *all* landed is dropped, though — the base branch reconciled those.

It never blocks a land. Two slices touching one file is often correct — a barrel
file, a lockfile, the same test helper — and the dispatcher cannot tell which of
those it is looking at. Deciding is yours; noticing is its job.

### Ports per slice

Slices that start servers (a mock API, a static server, a debugger port) collide when
they pick ports themselves. On consumer-b two sessions told "take your own ports" took
the same two at once, and one tested against the other's server and got a wrong answer
with no error. With `ports` in the config the prep gives each slice a block:

```ts
ports: { from: 20000 },           // 20000–20009, 20010–20019, … (size 10)
```

A slice gets the lowest block that no other worktree of this repo holds and that has
no port something is listening on, and keeps it in `.slice-ports` for as long as its
worktree lives. The session finds it as `SLICE_PORT_BASE` and `SLICE_PORT_COUNT` in
its environment, and its start prompt says the range, to start servers only there,
and to stop only processes it started, by PID — never `pkill -f`, which reaches other
slices' servers. Making your scripts read `SLICE_PORT_BASE` is your part. Two repos on
one machine should each have their own `from`.

### Quieting the paths that never matter

`overlapIgnore` in `slice.config.ts` takes path patterns the report should skip —
`*` inside one segment, `**` across them, a trailing `/` for everything under a
directory:

```ts
overlapIgnore: ["bun.lock", "lib/i18n/locales/*.json"],
```

Use it for paths where two slices touching one file tells you nothing because
their edits cannot interact: a lockfile, generated output, a locale catalogue each
slice adds its own keys to.

**Do not use it for a file every slice appends to** — a changelog, a manual-test
document, anything where each slice adds a numbered entry at the end. Those look
like the noisiest possible entry (every slice, every wave, the same path) and they
are the one file that collides *by construction*, because two appends at one anchor
conflict every time. `consumer-a`'s first wave reported four shared files: three
were locale catalogues that merged cleanly, and the fourth was `TESTING.md`, which
was the only real conflict of the four. Ignoring by how often a path shows up would
have hidden precisely the one worth reading.

### Two files, one number

A directory of numbered records — `docs/adr/0014-….md`, `migrations/0007_….sql` —
gets its next entry from whoever writes it. Two slices cut from one base both take
the same "next" number under different names. The paths differ, so the report
above says nothing, and both rebases apply cleanly. Without a check the base branch
ends up with two ADR 0015s, and every "ADR 0015" in the prose means both.

So the dispatcher looks for it twice:

- **While both are open**, in the same poll as the report above:

  ```
    ⚠ slices are adding files under the same number
       #31 #32  docs/adr/0015-event-log.md  docs/adr/0015-read-models.md
  ```

- **At land, after the rebase.** A file the slice added that sits under a number
  its rebased tree already has for another file is renamed to the next free
  number, with the original's width: `0015-read-models.md` → `0016-read-models.md`.
  azelf does the `git mv`. The agent's resolver then updates what refers to the
  file in the slice's own files — its name, its path, "ADR 0015" where it means
  this one — and azelf commits that as one `chore: renumber …` commit on the
  slice. The gates and the review run on it as on any resolution. An edit outside
  the slice's files throws the renumbering away.

  This runs where a conflict would go to the resolver unasked: under `--auto` or
  `--auto-resolve`, with a resolver configured. Otherwise the slice parks with the
  file, what took its number, and the next free one, and renaming it in the
  worktree and committing retries the land. `[f]` at the prompt lands past it.

A numbered file is one whose name starts with digits and a `-` or `_`; `1.png`
beside `1.webp` is one image in two formats. Two files in one entry, like
`0007_add.up.sql` and `0007_add.down.sql`, share a name up to the first `.` and are
not a collision. Where two different names under one number is normal, list the
directory in `numberedIgnore`, in the syntax of `overlapIgnore`:

```ts
numberedIgnore: ["fixtures/"],
```

## When a slice will not land

The dispatcher's promise is that you do not have to watch it. The moment that
promise breaks is when something needs a decision only you can make — so it asks,
once, with the reason on screen:

```
  ✗ #14 did not land — the spec review says BLOCK
     worktree: /…/repo-ticket-14
     [r] retry now   [f] land anyway   [p] park it   [q] stop the run
```

All four failure paths go through that question: a failed rebase, red gates, a
blocking review, or `slice-land.sh` refusing. A land refused because the base moved
after the rebase is not asked about at first: the dispatcher rebases again, twice at
most (see [Two dispatchers on one repo](#two-dispatchers-on-one-repo)).
Under `--auto`, gates that turned red after a clean rebase can go back to a session first:
see [below](#a-clean-rebase-that-turns-a-gate-red).
Non-interactive runs (`-y`, or no TTY) park automatically, which loses nothing and
lands nothing unreviewed.

Every review and every conflict resolution is saved in `.slice-reviews/`, one file per
slice: `ticket-<n>.md` for its reviews, `conflict-<n>.md` for its resolutions. `gates-<n>.md` is what the red gates of its last land said, until its next land. Each
attempt is added as `## Attempt k — <date> HH:MM`, newest last, so the BLOCK that
parked a slice is still there after the review that later passed it. A blocked land
names its file on the line under the ✗, as `review: /…/.slice-reviews/ticket-14.md`.

**Every spec review ends on one line in the run log**, under the review's text:

```
  spec review: PASS — 2 things it could not check:
    - the rejected alternatives in the parent spec (cut off)
    - the swipe, on a device
```

The reviewer puts each thing it could not check on an `UNVERIFIED:` line before its
verdict, and they are listed here, along with a parent spec it could not read or got
only in part. They never change the verdict; they make a PASS with holes look
different from a PASS. Both reviews are told which gates already passed on the diff,
and to run nothing: on consumer-a a review tried to run the tests, was refused, and
called them unconfirmed.

**A review that could not run says so.** The spec review fails closed: no answer
reads as a BLOCK. But the line, and the park, say why there was no answer, not that
the reviewer said BLOCK:

```
  spec review: did not run — ENOENT: Executable not found in $PATH: "claude"
  ✗ #14 did not land — the spec review could not run — ENOENT: …
```

Fix what it names, then `azelf retry 14`. A diff with a NUL byte in it is no longer
one of those reasons. A prompt goes to the agent as an argument, and an argument
cannot hold a NUL, so every NUL in a prompt is written as the two characters `\0`.
On consumer-a a source file that used a NUL as a map-key separator took the whole
run down inside the review.

**The plan-level review is the run's last word.** When review is on, every ticket
has closed, and two or more slices landed in the run, the agent reads the whole plan
as one diff, for what no per-slice review can see: the seam between slices. Everything has landed by then, so it cannot block.
It ends on `FINDINGS: <n>`, and the run ends on one of:

```
  plan review: no cross-cutting findings.
  plan review: 2 findings, all of it already landed → /…/.slice-reviews/plan-<stamp>.md
  plan review: no result — it did not return, or gave no count → /…/.slice-reviews/plan-<stamp>.md
```

With one slice landed there is no seam, so no agent is asked. The run says
`plan review: skipped — one slice landed in this run (#87), and its own review covered it.`
With none landed it says nothing.

The last two exit 2. A review with no count is not read as a clean one, the same way
a spec review with no `VERDICT:` line is read as BLOCK. azelf files nothing from the
findings: whether one is a ticket, three, or none is yours to decide.

| exit | meaning |
| --- | --- |
| 0 | every ticket landed |
| 1 | work is left: something is parked, or the dispatch was refused |
| 2 | every ticket landed, and the plan-level review has findings or no result |
| 64 | a flag was wrong |
| 75 | the tracker could not be reached while the plan was read: try again later |

### Letting an agent resolve a rebase conflict

One of those four is mechanical, and it is the one a wave produces by construction:
two slices in one feature area both edited one file, the first landed, and the second
now cannot rebase. The overlap report predicts this correctly and there is nothing to
do with the prediction — retry re-fails, land-anyway is dangerous, park defers. So a
rebase conflict gets a fifth option:

```
  ✗ #19 did not land — the rebase onto the base branch failed
     worktree: /…/repo-ticket-19
     conflict: lib/categoryWindow.ts  tests/lib/categoryWindow.test.ts
     [a] let an agent resolve it   [r] retry now   [f] land anyway   [p] park it   [q] stop the run
     what now? [a/r/f/p/q] a

  resolving #19's conflict with master (2 files) …
     ✓ rebased onto master, clean, no markers left — the gates run next
     ⚠ lib/i18n/locales/es.json was in the diff before and is not now
     transcript: /…/.slice-reviews/conflict-19.md
```

The agent is given the conflicted files, **this slice's ticket body**, and the commits
it is rebasing over — both intents, so it can tell what the two sides were each trying
to do — plus rules that are not advice: "keep both sides" is valid only when git's
`=======` falls on a block boundary, never resolve by discarding a side, and stop and
say so if the two genuinely cannot coexist. That first rule is there because a blind
union resolution of exactly this conflict put `=======` inside a `describe(...)` body
and produced `error TS1005: '}' expected` across ten files.

**The resolver edits; azelf runs the git.** It is called once per commit the rebase
stops on, with that stop's files, and told not to run `git add`, `rebase --continue`
or `--abort`. When it returns, the dispatcher checks that stop: no conflict markers
left in those files, and nothing changed outside them. Only then does it
`git add -A` exactly those files (so a resolution that deletes a file stages the
deletion) and continue the rebase, and if the next commit stops too, the resolver is
called again. A resolver that decides the two sides cannot coexist leaves the files
alone and prints one line starting `IRRECONCILABLE:`, which becomes the reason the
resolution is rejected. The park then says what the conflict collided with, when this
run landed it, and how to re-port the slice by hand:

```
     it collides with #101, which landed components/capture/VideoEditor.tsx while #102 was open
     to re-port it by hand: azelf hold 102, rebase it onto main in its worktree and commit, then azelf release 102 — the moved branch retries the land
``` This split exists because a resolver told to finish the
rebase itself needed permission for `git add`, which `acceptEdits` does not grant,
and correct resolutions were thrown away with the rebase still in progress.

**A held index lock is waited out, not judged.** If the `git add` or the
`rebase --continue` fails because another process holds the worktree's
`index.lock` (an editor's background `git status`, say), the dispatcher prints
`the worktree's index is locked (another git process?) — waiting for it …` and tries
again, for about 16 seconds in all (`SLICE_LOCK_RETRY_MS`, default 250, scales the
waits). A lock still there after that rejects the resolution with the lock file's
path: a git process that died holding it leaves it behind, and removing it is yours
to decide. That lock stops the abort too, so the run says the rebase is still in
progress in the worktree instead of "the branch is as it was".

**Nothing takes the resolver's word for it.** Once the rebase is through, the
dispatcher checks the worktree itself: `git status` clean, the base commit the
rebase started from actually an ancestor of `HEAD`, and no conflict markers left in
any changed file. Then
the ordinary gates and the spec review run, unchanged — a resolution is held to
exactly the standard the code it is fixing was. Any of those failing means the resolution is thrown
away — `git rebase --abort`, and a `reset --hard` back to the commit the branch was
on if the rebase had already finished, so "the branch is as it was" is
true even when there was no rebase left to abort — plus a saved transcript and the
same `[r/f/p/q]` question with the reason named. One attempt per branch head: a failed resolution parks, and only a new
commit, or `azelf retry`, makes the slice eligible again.

**The base can move while the resolver works**, and a resolution is not thrown away
for it. A resolver gets twenty minutes a stop, and another land in that time (this
run's, or a second dispatcher's) is ordinary. The check above is made against the
commit the resolution rebased onto, and the land then rebases again over what
arrived since. That usually applies cleanly. If the new commits conflict too, the
resolver gets one more pass; after two, the slice parks with
`<base> moved twice while the agent was resolving`, on the last base it reached.

**The resolver can run the checks, if you say which.** A headless run may run nothing
it was not allowed, so without `resolverCommands` the prompt tells the resolver it
cannot run commands and that the gates run after it; on consumer-b the transcript had
read "every Python call in this session was refused" under a rule asking for the
project's checks to pass. With the list, the prompt names the commands and asks for
them to be run before it finishes. Keep it to what a resolution needs to prove itself.

**A red gate right after a resolution goes back to the resolver once.** It gets the
gate's output and the files this branch changes, may edit those and nothing else, and
its edit is committed as its own commit — `fix: the resolution — the gates said: …` —
so the review reads the repair as what it is. Then the gates run again:

```
  ✗ #105 not landed — `test:meldungen-inventar` exited 1
      anzahl: expected 196, got 197
  the gates are red after the resolution — giving the resolver one round with their output …
     ✓ repaired scripts/meldungenInventar.json and committed — the gates run again
     transcript: /…/.slice-reviews/repair-105.md
```

A repair that strays outside the slice's files, leaves markers, changes nothing or
says `IRRECONCILABLE:` is reset, and the slice parks as a red gate always parked; so
does a gate still red after the repair. One round: the repair commit moves the head,
and a retry rebases clean, which is no resolution.

Files that were in the slice's diff before and are not after are **reported, never
gated**. A legitimate resolution can drop a file — the base branch may already have
made the same change — but so can a resolver that quietly deleted the slice's work,
and telling those apart is a human reading one line.

Under `--auto` this happens without asking, because `--auto` already lets an unwatched
agent write code that reaches the base branch gated only by the gates and the review,
and a resolution passes through the same gates and the same review of the rebased
diff. It is strictly less exposure than the slice it is fixing. `--no-auto-resolve`
opts out, and the honest counter-argument is worth knowing: a bad resolution is harder
to spot in review than bad new code, because the diff reads as somebody else's work.

Without `--auto` the conflict is offered as `[a]` at the prompt, and a run under `-y`
or without a terminal parks before the offer. `--auto-resolve` hands it to the agent
there too. The slice's code was released by whoever ran `slice-done.sh`; the
resolution was written afterwards and nobody released that. So with `--review` on,
the spec review **blocks** a slice whose rebase the agent resolved, where it is
otherwise advisory without `--auto`. With review off the gates are the only check on
the resolution, and the run header says so. `--auto-resolve` with an agent that has
no resolver is refused before anything is dispatched.

### A clean rebase that turns a gate red

Two slices can break each other without a conflict in git: one adds an entry to a list a
guard test checks, the next has made that entry obsolete. The second is rebased cleanly at
its land and its gate is red. Under `--auto` it then goes back to a session, once, when all
of this is true:

- its session declared it done with `slice-done.sh`,
- a land rebased it onto a newer base since then, and the rebase had no conflict,
- a gate is red after that, and it did judge the slice (CI that never started did not),
- the same gate is green on the base alone.

For the last one the dispatcher runs that one gate on the base's commit in a throwaway
checkout, `<worktree>-gate-on-base`, installed like a prep, as
[`azelf on-base`](#azelf-on-base-ticket----command) does. It costs an install and the gate,
under the [gate lock](#two-dispatchers-on-one-repo).

```
  ✗ #43 not landed — `bun run test` failed
  red after a rebase without a conflict — running `bun run test` on main alone (3e812a7) …
    on main: ✓ `bun run test` — 41s: 212 passed
  ↩ #43 goes back to a session, once: `bun run test` is red after the rebase and green on main alone. Its output is in /…/repo-ticket-43/.slice-reviews/last-block.md.
```

The rebase may be an earlier land's: one that was stopped during the gates, or parked on an
install that failed. The worktree's git dir has the base the slice was on before
(`azelf-land-base`), until the slice is marked done again or sent back. A slice rebased by
hand since is not sent back.

The new session works in the same worktree, on the rebased branch. The file has the gate's
whole output and the commits the rebase brought in that change files this slice changes
too, and `.slice-ticket.md` and the start prompt point to it. When that session is done, the
slice is landed like any other.

Otherwise it parks, as red gates do:

- **Red on the base too:** the slice is not the cause, and the line says so: ``the gates are
  red — `bun run test` is also red on main``.
- **The base could not be judged:** the install failed there, the command could not be
  started, a gate over the changed files found none of them, or the gate waits for CI on a
  pushed commit (`ciRuns`). The log says which.
- **Red again** after it was sent back once in this run.
- **Without `--auto`:** nothing is sent back and nothing is run on the base.

The line of a slice parked on a red gate names `azelf relaunch <ticket>`, which sends it
back with the same file.

### A lockfile that does not match

A slice that changes a `package.json` and not bun's lockfile has green gates, because
`node_modules` still has everything. Once it has landed, no worktree can be cut from the
base any more: a prep installs with `bun install --frozen-lockfile`, which refuses that. So
the land asks first, after its rebase and before the gates, with the same install as a dry
run. When the lockfile does not match, nothing lands. Under `--auto` the slice goes back to a
session, once per run, with what bun said; without it, or the second time, it parks as red
gates do.

```
  ✗ #43 not landed — bun.lock does not match package.json — run 'bun install' in the slice's worktree and commit bun.lock
      error: lockfile had changes, but lockfile is frozen
      note: dependencies in package.json changed since bun.lock was saved: two was removed
  ↩ #43 goes back to a session, once, to bring its lockfile up to date. What bun said is in /…/repo-ticket-43/.slice-reviews/last-block.md.
```

Only a slice that changed a `package.json` is asked about, and only where the lockfile is
bun's and decides the install. With an `install` of your own, npm, pnpm, yarn or no lockfile
there is no such check.

A base can still get there, by a commit made by hand. Then the first prep finds it, and
nothing that needs a new worktree is started, whatever its ticket is:

```
  bun.lock does not match package.json on main — starting nothing new until that is repaired: run 'bun install' on main and commit bun.lock. Slices that have a worktree go on and land.
```

A slice that has a worktree and changed neither file is installed with `bun install --no-save`,
which leaves the lockfile as it is. The run looks at the base every round, and starts
tickets again once a commit there changed a `package.json` or the lockfile. When nothing else
is left to do before that, it ends with the reason and the command that picks it up. This
holds for an `install` that is bun's frozen form too.

### Refreshing after a rebase

A rebase brings the base's changes under a slice, and some of them want a step run
before the gates judge the tree: a generator whose output is tracked, an environment
pinned by a file the base moved. `install` already runs again when the base moved a
lockfile; `refresh` is the same idea for everything else:

```ts
refresh: [
  { when: ["requirements*.txt"], run: [".venv/bin/pip", "install", "-r", "requirements-dev.txt"] },
  { when: ["scripts/inventory.json"], run: ["node", "scripts/inventory.mjs", "--write"], name: "inventory" },
],
```

After the rebase, each step whose `when` (the overlap report's patterns) matches a
file the base's new commits changed runs in the worktree, in order. Tracked changes
the steps leave are committed on the branch as one commit, `chore: refresh after the
rebase — <names>`, so a regenerated file lands and the gates judge it; an install
leaves nothing to commit. A step that fails parks the slice with the step's name, and
the retry runs the steps again. This is what a step that ran looks like:

```
  #105: the rebase brought scripts/inventory.json — refreshing: inventory …
     ✓ refreshed: committed scripts/inventory.json (inventory)
```

The land refuses a worktree with uncommitted files before it runs any of this, so a file
you wrote after `slice-done.sh` does not go into that commit. What a step that failed
leaves behind would be refused the same way at the retry, so the land takes it out again
and prints the command that shows it (`git stash show -p <commit>`; it is not in the
stash list). A dispatcher that is killed during a step cannot do that: commit or
revert what is there, then `azelf retry <ticket>`.

What the base brought is counted from a record, not from the land's own rebase. Each
worktree has one, `azelf-base` in its git dir: the base commit it was last installed and
refreshed against. The prep writes it, and it moves once everything due has run. So a
slice its session rebased is installed and refreshed at the land too, unless the session
ran [`azelf refresh`](#azelf-refresh-ticket) itself. A worktree prepped by an azelf
older than the record has none: there the land counts from where the branch sat before
the land's rebase.

On consumer-b two things wanted this: a generated inventory file merged by hand at a
conflict with its count wrong by one, and a venv shared through the install step that
main's `requirements.txt` had outrun, so every slice's suite was red for a reason none
of them caused.

### What retries a parked slice

**A parked slice is retried when something its failure depended on changes**, and
never on a timer. What counts depends on why it parked, and the park line names
exactly those:

```
  ✗ #42 did not land — the gates are red
     worktree: /…/repo-ticket-42
     parked (non-interactive) — retried when its branch moves, when master moves, or now with: azelf retry 42; sent back to a session with: azelf relaunch 42
```

| retried when | for a slice parked on |
| --- | --- |
| **its branch moves** — you committed a fix in the worktree | anything |
| **the base branch moves**, at most twice per branch head | red gates, or `slice-land.sh` refusing |
| **the ticket's body or comments change** on the tracker | a spec review that could not run, or a BLOCK under `--auto` (below) |
| **`azelf retry <ticket>`**, next round | anything |

Under `--auto`, editing the ticket after a BLOCK that was a verdict does not re-review the
same code. The slice goes back to a session with the new ticket and the finding, as
[`azelf relaunch`](#azelf-relaunch-ticket) does, and is gated and reviewed when that session
is done. When the code was already right, the session says so and finishes. A BLOCK with no
edit stays parked: whether the code or the ticket is wrong is a person's call.

A rebase conflict gets only the first and the last: a resolver run can take twenty
minutes, and a moving base rarely removes a conflict. So does a slice CI could not judge
(parked as `ci`, see [CI as a gate](#ci-as-a-gate)): CI does not come back because the
base moved. And so does a slice whose session [never came up](#a-session-that-never-comes-up)
three times in a row, or whose prep failed, and one whose sessions
[left without finishing](#a-session-that-leaves-without-finishing) or
[crashed](#troubleshooting) each time: there the retry starts a session, and lands nothing.

The base-branch trigger covers a flaky test fixed on master, and a slice that lost the
fast-forward race to other lands three times in one try (a lost race is otherwise
rebased again on the spot): in both the branch was never the problem. It is
capped because every land moves the base, and a slice whose own code is red should
not re-run the gates after each one; after two it says so once and waits for one of
the other triggers. The ticket trigger covers a BLOCK against a stale ticket, which is
fixed on the tracker, not in the branch. It costs one tracker call per review-parked
slice per round.

**Among the slices ready in one round, one retried only because the base moved goes
last.** The round lands one slice, in the order of the run's tickets, except that a
slice un-parked by the base-branch trigger alone waits behind everything else that is
ready: a branch that moved, a requested retry, an edited ticket and a slice that was
never parked all carry something new, and the base-moved one does not. What it is about
to be rebased onto may well be the slice behind it in line — three slices parked by one
shared-budget guard, one of them fixed, and the fixed one landed last after each of the
others had spent an automatic retry failing the same guard. The deferral holds until the
slice lands, parks again or its branch moves; the round says `#41 first — #40 is retried
only because main moved`. It holds for a slice that `azelf first` moved up as well.
Across a restart there is no park state, and the order is the one of the command.

`azelf retry <ticket>` is for everything else — you know the answer changed and azelf
cannot see why. It drops a `.slice-retry` marker into the slice's worktree, and the
running dispatcher consumes it next round. It is not how to skip the review: to land
a slice without it, run `./scripts/slice-land.sh <ticket>` from the main checkout,
which fast-forwards, pushes and closes without the dispatcher's gates or review.

A parked ticket that is closed some other way — landed by hand, usually — leaves
`parked` the next round (`#17 was closed outside this run — no longer parked`), so it
no longer counts against the run.

This replaced a real loop. A blocking spec review used to fail the land, leave the
ready marker on disk, and have the next round re-run the gates and both reviews
against the identical diff — for the life of the run. One run spent about an hour of
review calls that way before anyone noticed. A verdict on an unchanged diff cannot
change, so retrying it was never optimism, and none of the triggers above fires on
an unchanged diff and an unchanged ticket.

When every open slice is parked, nothing is running and no trigger has fired, the run
stops rather than poll: every trigger is an outside event, and starting the
dispatcher again is the retry — a new run starts with nothing parked. It ends by
naming every parked slice and exits non-zero, because "the run ended" and "the work
is done" are different things.

It stops the same way when the rest waits for a parked slice, however deep: it is blocked by
one, it was refused the DB lock that one holds, or it is behind it in the `exclusiveLockLabel`
group. Such a run used to go on until someone looked. The parked list says what each one holds up:

```
  nothing can advance — every ticket left is parked, or waits for one that is.

── parked (1) ─────────────────────────────
  #40  the gates are red
     /…/repo-ticket-40
     blocks #41, #42
```

A session that is still open and waits for that lock does not keep the run going either. It
stays open in its tab, and the next run goes on with it. As long as something else is running,
a parked slice can still be taken up again, by a land that moves the base or by you.

### A session that never comes up

A start has the launcher's window to open its agent: two minutes under `warp()`, one under
`tmux()`. When the window is over and there is no session, the run says so before it starts
the slice again, with the reason when `slice-session.sh` left one. That is its exit code and
the end of its error output, and a refusal it makes on purpose (a closed ticket, an open
blocker, a hold) counts as well:

```
[round 5] never came up: #40 — launched via warp over 120s ago and slice-session.sh ended with exit code 1 before its agent was open (start 1 of 3 before it is parked). Check where it should have opened; it will be relaunched.
       error: slice.config.ts's agent has an empty sessionCommand.
```

After the third such start in a row the slice is parked, and its slot goes to the next
ticket:

```
  ✗ #40 is not started again — no session came up in 3 starts in a row: slice-session.sh ended with exit code 1 before its agent was open. Look at its tab, or start it by hand, which shows the error: cd /…/repo-ticket-40 && ./scripts/slice-session.sh 40
       error: slice.config.ts's agent has an empty sessionCommand.
     worktree: /…/repo-ticket-40
     parked — started again when its branch moves, or now with: azelf retry 40
```

`azelf relaunch 40` starts it again as well. So does the command in the message: once that
session is up, the slice is no longer parked.

A session started by hand in a slice that is marked done takes that mark away, and keeps
its report for the ticket. The slice is not landed while the session is open. If a land was
already running its gates, it stops before it pushes. A ticket started by hand while the run
preps it keeps its worktree, and the run leaves it to that session.

A prep that fails is such a start too. The run says so in the same round, and the ticket
gives its slot to the next one:

```
  ! #40 failed to prep — skipping this round (start 1 of 3 before it is parked)
```

After the third in a row it is parked, with the end of what the prep printed as errors and
the output of the install. It has no worktree then, so `azelf relaunch` does not know it, and
`azelf retry` or the command in the message starts it again. Three failures do not count: one
while the tracker cannot be read, one that left the disk below `minFreeDiskGb`, and one over
[the base's lockfile](#a-lockfile-that-does-not-match).

An agent that ends with an error within 30 seconds did not come up either: a `wrapCommand`
that does not exist, an agent that is not on the tab's PATH, a flag it does not know. The
report then says `its agent's command could not be run (exit code 127)` or `its agent ended
with exit code 1 as soon as it was opened`. In a terminal the agent has its error output to
itself, so what it said is in its tab, and the report has it only for a command that was not
found and under `tmux()`. An agent that ended with 0 or by a signal, and one whose slice
waits for the DB lock, was relaunched, landed, or said it was done, did come up. So did one
that was open for longer, however it ended. That sets the count back to zero.

**When it is not the ticket.** Two different tickets whose starts fail one after the other, with
no session coming up in between, point to the launcher, or to something else that every start
needs. The run says so once and parks none of them. If the first was parked already, as with
`--max 1`, that is taken back:

```
[round 7] no session comes up at all — the starts of #40, #41 failed one after the other, and none came up in between. That is not the tickets, so none is parked for it. Trying one ticket every 2 minutes until one comes up, for 30 minutes:
    #40: no session has started
    #41: no session has started
```

It then tries one ticket per launcher window. A third ticket is among them, because two can each
be broken in their own way. When a session comes up, tickets start as before, and the failed
starts count as one for each ticket. A ticket that goes on failing while others come up is
parked in the end. After 30 minutes without a session (`SLICE_START_OUTAGE_SECONDS` changes
that; a sleep of the Mac starts them again) the run tries no more. It lands what is still
running, and ends with that reason, how the last starts failed, and the command that picks it
up again. A prep that fails counts here as well, except under `manual()`.

Under `manual()`, and when
a launcher failed and the command was printed for you, nobody may have pasted it yet: the
run prints it again after the window, and does not park the slice for it.

### A session that leaves without finishing

Under `--auto` a session whose gates will not go green is told to leave the worktree as it is
and exit. The run starts the slice once more, and that session is told that the one before it
left without finishing, so that it tries another way. When it leaves the same way, the slice
is parked and its slot goes to the next ticket:

```
  ✗ #40 is not started again — its session ended twice in a row without finishing: not marked done, no new commit, not handed over. Uncommitted: src/a.ts, src/b.ts. The last one said: the suite is red. A gate it could not get green is the usual reason: look at git status and git diff in its worktree, and at what the sessions did in /…/.claude/projects/-…-repo-ticket-40
     worktree: /…/repo-ticket-40
     parked — started again when its branch moves, or now with: azelf retry 40
```

What the last one said is there when it ended with `slice-finished.sh --stuck`.
`azelf relaunch 40` and a session started by hand take the slice up again as well, and so does
the next run. The count begins again then.

A new commit sets the count back to zero, and a rebase alone is none. Not counted are a
session that waits for the DB lock, one that azelf ended itself, and
[a crash](#troubleshooting), which is any end but exit code 0 and has a count of its own. A session that leaves commits
and a clean tree is finished as before, and lands. Without `--auto` no slice is parked for
this.

### Fixing a slice by hand while the dispatcher runs

A running dispatcher leaves a worktree alone while a rebase, merge, cherry-pick or
revert is in progress in it. It does not land it, relaunch it, or stop the run on its
account, and it says so once:

```
  #54: a rebase is in progress in its worktree, with no session running there — someone is fixing it by hand, most likely. Not landing or relaunching it until the rebase is finished or aborted.
```

Without that, a land that found the branch behind the base started its own rebase,
failed on yours, and ran `git rebase --abort`, which threw your resolution away.

A rebase the conflict resolver started belongs to its dispatcher, and a dispatcher
killed in the middle of one leaves it stopped with nothing to finish it. The next run
says so instead:

```
  #54: a rebase is in progress in its worktree, left by the conflict resolver of a dispatcher that is no longer running (pid 30498). Nothing will finish it: finish it by hand, or git -C ../repo-ticket-54 rebase --abort — either way it is back in the run once the rebase is over.
```

**Hold the worktree for anything longer**, or anything another session might
mistake for a leftover. On consumer-a a hand re-port of a parked slice was
mid-rebase, its resolutions unstaged, when another session taking over the run read it
as stale, ran `git rebase --abort` and removed the worktree. `azelf hold <ticket>`
puts git's worktree lock on it, and then:

- the dispatcher does not land, relaunch, rebase or finish it, and the run waits for
  it as it waits for a rebase. It says so once, and once when it is released:

  ```
    #102 is held by alex since 14:55 (re-porting onto #101) — not landing or relaunching it until azelf release 102
  ```

  Still held `quietAfterMinutes` later (30 by default), it says so once more, with the
  same who, why and release: `[round 31] #102 is still held by alex since 14:55 (…)`.
  The round line counts `N held`, and a run that ends with holds lists them with the
  command that releases each. A hold has no process behind it and never expires.
- `slice-land.sh` refuses it before taking the land lock, and `slice-session.sh` opens
  no session in it (`azelf provision` still works).
- `git worktree remove` refuses it, even with one `--force`, whoever runs it.

Any lock git has on a slice worktree counts the same way, with its own reason and
`git worktree unlock` as the release. Git has no lock against `git rebase --abort`;
the `/azelf` command tells an agent never to abort, reset or remove a worktree it did
not start, and to ask about a rebase with no session behind it.

**A slice can hold itself.** A session stuck on something only a person can do (a
sign-in that needs a browser, a confirmation prompt nobody answers in its tab, a
device, a secret, a decision the ticket reserves for a person) runs
`./scripts/slice-done.sh --hand-over "<what to do or decide>"`. That is `azelf hold` by
`its session`, with its reason, and `.slice-interrupted` with it. On consumer-a two
slices stopped on a person and sat idle in their tabs, and the run waited on their live
sessions and said nothing. Had either tab been closed on a clean tree with commits,
`--auto` would have landed half a ticket. Now the run says it, and once more if the
slice is still held `quietAfterMinutes` later:

```
  #102 is held by its session since 20:24 (sign in to the database's MCP server, then apply migrations/0042_add_owner.sql) — not landing or relaunching it until azelf release 102, then tell its session to go on, or finish it by hand and run ./scripts/slice-done.sh in its worktree — a session that has ended is started again
```

After the release, a session still open in its tab is waited for, and one that has
ended is started again: the commits it left are not read as a finished ticket. A
person who finished the work by hand runs `slice-done.sh` in the worktree, and that
lands it. The hand-over needs neither a clean tree nor commits, and refuses an empty
reason, a report or `--leave-conflict` beside it, and a worktree that is already held.
`slice-done.sh` refuses any argument it does not know, where it used to ignore them and
mark the slice done.

One gap is left: the seconds between a commit and the rebase you run after it. The
commit moves the branch, which retries a parked land, and a land that starts in that
gap rebases first. Your `git rebase` then fails with git's "already a rebase-merge
directory" message; nothing is lost. So start the rebase before you commit, or leave
the rebase to the dispatcher: commit your fix, and the land it triggers rebases it.

### A land that stopped after its push

Once `slice-land.sh` has pushed, it writes `.git/azelf-landed-<ticket>.txt`. The
record holds what landed and the close comment, and the script deletes it as its last
step, once the ticket is closed. The ticket is closed before the worktree is removed,
because removing a worktree full of `node_modules` takes long enough to be cut off.

If the land is cut off anyway (a terminal crash, a killed dispatcher), run it again:

```
./scripts/slice-land.sh 101
── finishing the land of #101 — it pushed as 46802d7 at 2026-10-08 14:31, and the process running it stopped before it was done ──
```

It finishes from the record, even if the branch is already gone:

1. It checks that `origin` has the landed commit, and refuses if not.
2. It releases the DB lock if the branch held it.
3. It closes the ticket with the saved comment.
4. It removes what is left of the worktree. A worktree that is only missing tracked
   files, at the landed head, is force-removed. Anything with a modified or untracked
   file is left in place. So is a worktree git can no longer read, with the command to
   remove it.

A dispatcher does the same, before its first round, for every ticket in its run that
has a record, and never preps that ticket again. A record for a ticket outside its run
gets one line, naming the command.

### A check after every land

Gates judge the slice before it lands. Some checks can only run after it: a deploy
from the base branch, for example. Under `--auto` nobody looks at that deploy before
the next slice lands on top of it. `afterLand` is such a check:

```ts
afterLand: ["./scripts/health-after-deploy.sh"],
```

- **When it runs:** `slice-land.sh` runs it as its last step, after the push, the close
  and the cleanup. That covers every land: the dispatcher's, one by hand, and the
  finishing of an interrupted one. It runs in the main checkout, with `SLICE_TICKET`
  and `SLICE_LANDED_HEAD` (the full SHA) in its environment.
- **The land lock:** the lock is still held while it runs. The next land, from this
  dispatcher or another one or by hand, waits until the check has passed.
- **When it fails:** the land stays. It is pushed and closed. `slice-land.sh` exits 3
  with `✗ afterLand failed (exit N) — #n is landed and closed`. A dispatcher records the
  slice as landed and lands nothing more. Sessions in their tabs keep working. It
  exits 1 with the command that picks the run up once the base is fixed:

  ```
    stopping: #101 landed, and afterLand failed after it. It stays landed and closed; …

      ./scripts/azelf run --auto -y 102 103
  ```

  Whether the base needs a revert is your call. azelf does not undo a land.
- **No timeout.** The command bounds itself (`curl --max-time`, a loop with a deadline).
  One that hangs holds the land lock, and every other land gives up after five minutes
  of waiting and parks.
- **A land killed while its check runs** does not run the check again: the record is
  already gone by then.

### CI on the base after a land

The push to the base branch starts its CI anyway. `afterLandCi` reads that run's verdict
on the landed SHA instead of starting one of its own, as `ciRuns` does before the land.
That is one CI run per land, not two:

```ts
afterLandCi: { workflows: ["Tests", "Docker-Gate"] },   // deadlineMinutes: 30 by default
```

- **When it reads:** once a round, one `gh run list` per land still open, counting only
  the runs of pushes to the base branch. It does not hold the next land. That would be
  `ciRuns` again, a CI wait per land, so a land that falls inside a red run's minutes
  lands on top of it.
- **Green:** ``CI on main at 3e812a7 (#246's land): `Tests`, `Docker-Gate` passed``.
- **Red:** the landing stops, as for a failed `afterLand`. The land stays landed and
  closed, and the run prints the run's URL and the command that picks it up again:

  ```
    ✗ CI on main at 3e812a7 (#246's land): `Tests` ended in failure — https://github.com/…/actions/runs/…
    stopping: #246 landed, and CI `Tests` is red on main at 3e812a7 after it; #247 landed on top of it before the result came in. It stays landed and closed; …
  ```

- **Never started** (an account out of minutes): said with GitHub's words and noted in
  `.slice-reviews/landed-without-ci.md`. Nothing stops.
- **Cancelled by a newer push** (a workflow with `cancel-in-progress` on the base): when
  that push was a later land of this run, its run judges both, and the line says so.
  When someone else pushed, the next run on the base decides, and this run stops
  watching. Cancelled with nothing after it, the land is noted.
- **No run before the deadline:** noted, with the question whether the workflow runs on
  a push to the base at all.
- **The last land** is waited for before the run's last lines, up to the same deadline
  (`waiting for CI on main for #246, #247 (at most 30 min) …`). Ctrl-C ends the wait.
- **`--no-ci`** reads nothing, and notes every land.

Leave out a workflow that is red on the base for reasons of its own: it would stop
every run. It needs `gh`, signed in, and an origin on GitHub; a run whose origin is not
on GitHub says so in its preamble and reads nothing. A restarted run does not read the
lands of the run before it.

## Two dispatchers on one repo

A second dispatcher can run a different set of tickets while the first is still
going, say `azelf run 31 32` next to `azelf run --auto 24 25`. Each run claims its
tickets before `proceed?`, and a run over a ticket that a running dispatcher already
has refuses to start:

```
✗ #102, #103 are already being dispatched by another run (pid 45696, since 14:55): azelf run -y --auto 102 103 104 107 108
  Two dispatchers on one ticket race each other's rebases, sessions and lands. Stop that one first, or run the rest on their own:

    ./scripts/azelf run -y --auto 107 108
```

It refuses rather than dropping the held tickets, because that would change the plan
you just read. `--plan` names the holder and claims nothing. The claims are released
when the run exits. A run that was killed leaves them behind, and the next run takes
them over with a line (`took over #102 from a dispatcher that is no longer running
(pid 30498)`).

Each run lands one slice per round, which keeps its own lands apart and nobody
else's, so locks keep the runs off each other:

| lock | taken by | held for | when it is taken |
| --- | --- | --- | --- |
| `azelf-run-<ticket>.lock` | a dispatcher, for each ticket in its plan | the whole run | never waits: a live holder stops the run before `proceed?` |
| `~/.azelf/locks/<remote>/land` | `slice-land.sh` and `azelf push-main`, whoever runs them, from any clone of the remote | the whole land: fast-forward, push, cleanup, ticket close; the whole hand push | waits up to five minutes, then refuses |
| `azelf-gates.lock` | a dispatcher's gate run, and `azelf run --gates`; not `azelf gates`, a session's own check | one slice's gates | waits as long as the holder is running |
| `~/.azelf/locks/gate-slots/<n>` | a land, in any repo on this machine | from before its rebase to the end of its local gates | never waits: the land is put off to the next round. See [below](#landing-suites-at-once-across-repos) |

```
  waiting for ticket/41's land (pid 48213, since 14:02:11) …
  waiting for #31's gates (another dispatcher, pid 48190) …
```

The land lock is in the script and not in the dispatcher, because a land by hand
races a running wave just as much. With it, the second of two lands waits. Then it
either lands or refuses as "diverged". Without it, two `git merge`s fail on git's
`index.lock`, and that reads as a broken land.

**The land lock is keyed by the remote, not by the checkout.** What a land serialises
is pushes to one origin, and the clones of that origin on one machine do not share a
git dir: the dispatcher's clone and the clone a merge is made in by hand did not see
each other's lock, and the loser's push was refused. So it lives under
`~/.azelf/locks/<key>/land`, where the key is a hash of origin's URL as `git remote
get-url origin` prints it, less a trailing `.git`. Every clone of the remote takes the
same one, which is what lets `azelf push-main` and a land queue behind each other.
The ssh and https spellings of one remote are two keys; give the checkouts one
spelling. `AZELF_LOCKS_DIR` moves the root (the tests set it). A repo without an
origin keeps `azelf-land.lock` in its common git dir. The gate lock stays in the
common git dir: it is about load on one machine's checkout, which its worktrees share.

**A session this run did not start keeps the prompt it was started with.** A run restarted
with `--auto` does not land a session that was told a person releases it, and says so in its first
round. So that the session can check when someone tells it the mode changed, the run writes
`.slice-run-mode` in its worktree, which the next session there removes. `./scripts/slice-done.sh`
in that tab releases the slice, and `azelf relaunch` replaces the session once it has ended.

**One slice at a time goes from rebase to land, across runs.** The land lock covers the
push, which takes seconds. The rebase, gates and review before it take minutes, and another
run's land used to throw all of them away: on consumer-b three dispatchers on one repo lost
races for an hour, and one slice was reviewed three times and still parked. So a run takes a
reservation beside the land lock (`<key>/land-next`) before it rebases a slice, and gives it
back after the land or the park. A run that finds it held says so once, skips landing for that
round and does the rest of it:

```
  #146 waits for #150's land (another run, pid 41016): landing first would throw away its rebase, gates and review. Trying again next round.
```

A holder that is gone is taken over. A question to a person gives it back first, since the
person may be gone too.

**A land the base moved under is rebased again.** A merge by hand or `azelf push-main` still
moves the base, and takes no reservation. `slice-land.sh` then refuses the slice as diverged,
with exit 75. The dispatcher rebases it onto the new base (reinstalling and resolving as on the
first rebase), runs the gates again, and lands it in the same round:

```
  #103: master moved while it was being gated and reviewed (now 0e28eaa) — rebasing again
  #103 is behind master — rebasing before the gates …
  review skipped — the new commits on master touch none of #103's files
  landing #103 …
```

The review runs again only when the new base commits touched one of the slice's files,
or the rebase needed the resolver. Otherwise the slice's diff is the same byte for
byte. The gates always run again: a change next to the slice can break it without
touching it. After two such races in one try it parks as a land, to be retried when
the base moves again. `slice-land.sh` exits 1 for every other refusal, and those park
at once.

**The base the land works from is origin's.** `slice-land.sh` fetches before it moves
anything and fast-forwards the local base onto `origin/<base>` when it is behind. The
dispatcher does the same at the start and at the start of every round, before its
lands, so its clone stays current without a pull by hand. Everything downstream reads
the local base — the rebase target, the changed-file list, the overlap report, a gate
of your own that diffs against it — and all of it is wrong on a stale one: a slice cut
from origin reads as having written origin's commits. The local base may be ahead of
origin (slices are cut from it, and the next land pushes it) but not diverged from it;
that stops the run at the start, and mid-run it is said once and the next land refuses.

```
  main was 6 commits behind origin/main — fast-forwarded onto it (now 7a1b2c3)
```

A push origin refuses because it moved in the meantime is undone: the local base goes
back to where it was (`git reset --keep`, which refuses rather than overwrite uncommitted
changes in the main checkout), is fast-forwarded onto origin's new head, and the land
exits 75, which the dispatcher answers by rebasing. Before this, a refused push left the
local base sitting on the slice that had not landed, and every later rebase was made
onto it. A push refused for any other reason — a hook, credentials — is exit 1 after the
same undo. Land by hand only through `slice-land.sh`, and merge anything else into the
main checkout only as a fast-forward you then push with
[`azelf push-main`](#azelf-push-main), which takes the land lock first; a merge left
unpushed is the "ahead" case above, and a merge commit made elsewhere and pulled by
hand is what the sync does for you.

A slice whose branch the base already contains — it landed already, or the base was
moved past it by hand — parks as a land, not as red gates: `ticket/40 adds nothing to
main — every commit on it is already there`. If its work is on the base,
`./scripts/slice-land.sh 40` from the main checkout closes the ticket and removes the
worktree. `slice-done.sh` counts a slice's commits against `origin/<base>` as well as the
local base, and says so when the two differ.

The gate lock is about load. A single dispatcher already runs one slice's gates at a
time; without the lock, a second dispatcher's gates run on top of them. It does not
cover the test runs the sessions start themselves, which is what a gate's
[`retries`](#gates) is for.

A lock whose holder is no longer running (it crashed, or was killed) is taken over by
the next process that wants it, with a line saying so. "Running" means the pid and the
process's start time both match, so a reused pid does not keep a dead lock held.
There is nothing to clean up by hand.

### Landing suites at once, across repos

The locks above keep the runs of one repo off each other. Runs in different repos share
only the machine, and three of them would start three full test suites at once. On a Mac
with 10 cores, with four sessions beside them, that brought the load to 137: a suite that
takes 4 minutes alone took 36, and tests failed that pass alone. Measured on an idle Mac,
two suites at once are done sooner than one after the other. A third brings next to
nothing, and each then takes more than twice as long.

So at most two lands run their gates at once on one machine, however many runs and repos
there are. A land takes one of the gate slots in `~/.azelf/locks/gate-slots` before its
rebase, and gives it back when its local gates have ended, green or red. A run that gets
none says once who has them, and does not wait:

```
  #42 waits for a gate slot: the gates of #40 in api (pid 41016), #7 in web (pid 41388) are running on this machine, and landGatesAtOnce is 2. Trying again next round.
```

It gives the land reservation back, starts sessions, does the rest of its round and tries
again in the next one. The slice counts as `to land` meanwhile.

- **What holds no slot:** waiting for CI ([`ciRuns`](#ci-as-a-gate)), the reviews, and the
  conflict resolver. A land that needs a slot again after one of them, and gets none, is
  put off as well. It goes on from there later: the resolver is not asked again, and a
  review that passed is not paid for twice.
- **What neither takes one nor waits:** the gates a session runs itself
  (`./scripts/slice-gates.sh`), and `azelf run --gates`.
- **`landGatesAtOnce`** in `slice.config.ts` is the number, and `0` sets no limit. Each run
  goes by the one in its own config, and counts every land that has a slot, also those of
  a run with a higher number or none. Set it to 1 where one suite fills the machine.

## In a coding agent

`init` writes two prompt-shaped files into the repo, so every session in the project
gets the same contract:

- **`.claude/commands/azelf.md`** → `/azelf`. The dispatcher side: plan the waves,
  open the sessions, land what is ready, and the two failure modes worth knowing
  before you use `--auto`.
- **`.claude/skills/slice/SKILL.md`** → the `slice` skill. The session side, for an
  agent working inside a slice worktree: read `.slice-ticket.md`, build only that,
  commit with explicit paths, run the gates (`./scripts/slice-gates.sh`), and run
  `slice-done.sh` **only** if they are green and the start instruction said to. Without `--auto` it says not to, and
  the session stops and reports instead. `startPrompt` names this skill.

`azelf init --codex` also writes `/azelf` to `~/.codex/prompts/azelf.md`, frontmatter
stripped. That path is from Codex's documented layout and has not been verified here.

Both are yours once written.

## Sandboxing

There isn't one, and that is the honest state. `wrapCommand` is the seam.

What was removed: a ~90-line macOS Seatbelt profile for
`@anthropic-ai/sandbox-runtime`, pinned to its 0.0.75 settings schema, tuned to one
machine's toolchain layout, and documented in its own comments as breaking
interactive input — so the recommended state was already off. A default profile that
is OS-specific, version-pinned and known-broken is worse than none.

One finding from that era survives as a warning, because any restrictive wrapper hits
it: **under Seatbelt `gh` cannot work at all.** It is a Go binary, Go on macOS verifies
TLS through the system verifier, and that needs the `trustd` mach service Seatbelt
blocks — `x509: OSStatus -26276`. The ticket is therefore fetched and written to
`.slice-ticket.md` before any wrapper is entered, which is why a sandboxed slice can
still read its own ticket.

## Runtime and limitations

**bun, not node.** `slice-run.ts` uses `prompt()` (a bun global with no node
equivalent) and top-level `await` with no build step, and the shell half reads the
config through `bun scripts/slice-config.ts --sh`, which makes bun a dependency of
*committing* as well as dispatching. Shipping this compiled, with a `readline`
prompt, is known work and not yet done — it is the single thing standing between
this and a project that does not already have bun.

That has one consequence worth stating up front: **a Python project still needs bun
on PATH**, because the loader reads a TypeScript config and the shell bridge shells
out to it. It also needs `AZELF_DIR`, since it has nowhere to install azelf, and runs
the CLI as `bun $AZELF_DIR/bin/azelf.ts` (see [What `init` writes](#what-init-writes)). The gates themselves are just argv, so pytest and ruff are no harder to
express than vitest and biome. The install step follows the lockfile, not bun: a
checkout without `package.json` installs nothing, one with `package-lock.json` runs
`npm ci` (see `install` in the configuration reference), so neither a Python repo
nor an npm repo meets a `bun install` it never asked for.

Known gaps, stated plainly:

- **`tmux()` has never been run end to end.** It is written and unit-tested; it has
  not driven a real session.
- **The Codex prompt path is unverified.** `~/.codex/prompts/azelf.md` comes from
  documentation, not from a working install here.
- **`github()` is the only tracker.** The contract is five methods and the seam is
  real, but nothing else has been written against it.
- **macOS is the tested platform.** The shell is bash 3.2 compatible and should work
  on Linux; `warp()` obviously will not.

## Troubleshooting

**Every gate fails in every worktree, but the main checkout is clean.**
Something gitignored is missing from the worktree. `git worktree add` never
populates ignored files. Add it to `provisionCopy`.

**A gate fails the land with "wrote to the worktree".**
That gate is not read-only. `--apply`, `--write`, `--fix` and `format` all rewrite
the tree. Use the checking form and keep the writing form in `format.sh`.

**`gh` fails with `x509: OSStatus -26276`.**
You are inside a sandbox that blocks `trustd`. See [Sandboxing](#sandboxing).

**Sessions never come up.**
Check the agent binary is on PATH — though the dispatcher should have refused
before prepping anything. Then check the launcher: `manual()` prints commands
rather than opening anything, and it is the default. The run's own output says what it knows:
[A session that never comes up](#a-session-that-never-comes-up).

**A ticket never leaves the plan.**
It has an open blocker. `azelf run --plan` prints the reason for every held ticket.

**A land or a gate run says "waiting for …" and does not move.**
Another process holds the land or gate lock, and the line names it by ticket and pid.
If that process is stuck, end it: a lock whose holder has exited is taken over. See
[Two dispatchers on one repo](#two-dispatchers-on-one-repo).

**"waits for a gate slot".**
As many lands as `landGatesAtOnce` allows (2 by default) run their gates on this machine,
in whatever repo, and the line names them. Nothing to do: the run goes on, and the slice
lands in a later round. See [Landing suites at once, across repos](#landing-suites-at-once-across-repos).

**A session crashed, or the machine restarted mid-wave.**
Nothing to do, unless the same slice crashes three times in a row (below). The next round finds that the pid in the slice's `.slice-live` is no
longer its session, and relaunches it in the same worktree:

```
  #41: its session (pid 52220) ended without clearing .slice-live — a crash, a restart, or a killed tab. Relaunching it.
```

That is for a session that died with its `slice-session.sh`. When only the agent ended, and
with anything but 0 (an error, a kill for lack of memory, Ctrl-C, a closed tab), that line
does not appear, and the slice is started again all the same.

Both leave `.slice-interrupted` in the worktree. While that marker is there, or the tree is
dirty, `--auto` does not read a slice with commits and no session as finished, so the slice
goes back to a session and its commits do not land as the ticket. A prep writes the marker
too, because no session has worked there since: a branch with commits whose worktree was
removed, or that came from origin, is not landed when its start fails or its tab never
opens. It is deleted right before the next agent opens. An end that azelf causes itself (a
land, a relaunch, the end of a wait for the DB lock) is no crash, and `slice-done.sh` lands
the slice whatever marker is there.

Under `--auto`, a slice whose agent crashes **three times in a row** with no new commit in
between is parked, and its slot goes to the next ticket. The line says how the last one ended,
what is uncommitted, and where to look:

```
  ✗ #40 is not started again — its agent crashed 3 times in a row, with no new commit in between. The last one was ended by SIGKILL (exit code 137) after 48s, as the system does when memory runs out. Uncommitted: src/a.ts. Look at its tab, if it is still open, and at git status and git diff in its worktree, and at what the sessions did in /…/.claude/projects/-…-repo-ticket-40
     worktree: /…/repo-ticket-40
     parked — started again when its branch moves, or now with: azelf retry 40
```

`azelf relaunch 40`, a session started by hand and the next run take it up again as well, and
the count begins again then. A crash after a new commit is the first of a new row; a commit
that was only rebased is not new. Not counted are a closed tab and a restart of the Mac
(SIGHUP, SIGTERM, or a session that is gone without a word), a session azelf ended itself, and
one that waits for the DB lock. An agent that ends with an error within its first 30 seconds
[never came up](#a-session-that-never-comes-up), and a session that
[left without finishing](#a-session-that-leaves-without-finishing) is counted apart.

When the agents of two different tickets crash one after the other, and no session gets
through in between, it is the machine or the agent's service and not the tickets. The run says
`every agent crashes`, parks none of them for it, and takes back a park it has just made. It
then tries one ticket at a time, at most one per launcher window, until a session is done, ends
with 0, or stays open for twice as long as the longest of those that crashed. The crashes
meanwhile count as one for each ticket. After 30 minutes (`SLICE_START_OUTAGE_SECONDS`) it
tries no more and ends as it does when
[no session comes up](#a-session-that-never-comes-up).

What `--auto` cannot tell from a finished ticket is an agent that ends with 0 in the middle
of its work, with a clean tree. Those commits are landed if the gates and the review pass.

**The run stops with "nothing can advance" and names the disk.**
Free space where the worktrees go is below `minFreeDiskGb` (default 10 GB). Only new
worktrees wait. Relaunches and lands carry on, and each land removes a worktree. Once
nothing is left running or to land, the run stops, because nothing inside it will free
space, and prints the command to run again. Free some space, or lower `minFreeDiskGb`,
and run it. A prep that fails partway, usually for lack of space, removes the worktree
it created, and the branch when it made that too and there is no commit on it.

**"bun.lock does not match package.json on main, where this slice was cut".**
A prep installs with `bun install --frozen-lockfile`, which refuses that. Run `bun
install` on the base branch, commit the lockfile, and start the ticket again. The prep
removed the worktree and the branch it had just made, so the next one is cut from the
repaired base. A branch that was there before stays: rebase it, as the message says. A
running dispatcher says it once and starts the tickets itself after the repair: see
[A lockfile that does not match](#a-lockfile-that-does-not-match).

**"… was still running after 10 minutes (installTimeoutMinutes)".**
The install hung, on a stalled registry connection for one, and was stopped with the
processes it started. At a prep it is tried once more by itself; the second time the
prep fails like any other. After the land's rebase the slice is parked: `azelf retry <ticket>`
installs again. `azelf on-base` says so and ends; run it again. If your install honestly takes that long, raise `installTimeoutMinutes`.

**You want to fix a slice yourself while the dispatcher runs.**
Hold it first (`azelf hold <ticket>`), and release it when you are done. Inside a
rebase or merge the dispatcher leaves a worktree alone anyway, and picks it up again
once it is finished or aborted. See
[Fixing a slice by hand while the dispatcher runs](#fixing-a-slice-by-hand-while-the-dispatcher-runs).

**The dispatcher says "azelf changed under this run".**
azelf was bumped in the main checkout during a wave. The dispatcher keeps running the
version it started with, and every session and land it starts from then on runs the
new one. Restart it with the same command when nothing is landing. See
[Install](#install).

**Marker files show up as untracked.**
`init` writes them to `.git/info/exclude`, which is per-checkout and not inherited
by a fresh clone. Re-run `azelf init` there.

## Repository layout

```
bin/azelf.ts            the CLI: init, run, drain, first, stop, retry, hold, release, provision, gates, push-main, hook
index.ts                the public surface a slice.config.ts imports
scripts/
  slice-run.ts          the dispatcher — waves, launching, landing, escalation
  slice-config.ts       the loader: finds and validates slice.config.ts
  slice-config-types.ts what slice.config.ts may say: types only, no run-time code
  slice-gates.ts        the gate contract and its three shapes
  slice-lock.ts         the land and gate locks and the machine's gate slots: taken whole, taken over from the dead, the land's keyed by the remote
  slice-hold.ts         holds: git's worktree lock on a worktree in use by hand
  slice-steer.ts        which runs are going in a repo, and the requests left for one (azelf drain, azelf first)
  slice-start-check.ts  asks startCheck whether tickets may start, with a time limit
  slice-unfinished.ts   how many sessions of a slice in a row left without finishing, or crashed
  slice-tracker.ts      the tracker contract and github()
  slice-overlap.ts      which live slices are editing the same files
  slice-launcher.ts     the launcher contract, manual/warp/tmux, autostart probe
  slice-agent.ts        the agent contract, claude/codex/custom
  slice-effort.ts       which effort level a ticket's sessions get, and the record of what it cost
  slice-preset.ts       stack detection for init
  slice-init.ts         markers, shims, generated files, the rc hook
  *.sh                  the shell half: session, land, push-main, done, commit, lock, format, gates
tests/scripts/          178 unit tests across the seam modules
docs/extraction-plan.md how this became a package, and what each seam cost
```

Gates for this repo itself:

```sh
bun run test        # vitest
bunx tsc --noEmit
bunx biome check .
```

## Design notes

### Why projects are called `consumer-a`

The comments record real incidents, and an incident is only worth writing down if
you can tell which project it happened in. The projects are private, so they get
opaque identifiers here and the mapping is kept out of this repo.

Where a name was doing real work, the comment states the PROPERTY instead — "one
live shared database with no point-in-time recovery" rather than any project name.
That is both less identifying and more useful to a reader who has access to neither
repo.

### Why the comments are so long

They encode incidents. The `.gitignore` fingerprint finding, the two zsh variable
traps in `db-lock-check.sh`, the tsc baseline that blamed a slice for errors
already on the base branch, the tree-wide formatter that rewrote 891 files under a
live session. Carry them with the code; a rewrite would have to relearn every one.

### Why a `.ts` config and not JSON

Three of the five seams need functions — a gate's `normalize`, a tracker's methods,
a launcher's `open`. JSON cannot carry them, and a plugin-name-plus-options scheme
would have to grow an escape hatch for every project that differs in shape. The
config is code because the seams are code.

## License

[MIT](LICENSE). Use it, change it, ship it in something closed — keep the copyright
notice and it is yours to do as you like with. Provided as is: `--auto` rebases and
fast-forward-merges real branches unattended, and that is your call to make.
