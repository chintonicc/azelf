# Steering a run that is going: drain, first, stop

**Status:** complete · agreed 2026-12-28 · Phases 1 (5394f76), 2 (67690f2) and 3 (e41a2cc) built 2026-12-28
**Written:** 2026-12-28
**Companion:** three consumer-b friction entries of 2026-12-21.

Written so it can be picked up cold. Tick the boxes as they land and add the commit hash
after the heading. Functions are named instead of lines: `slice-run.ts` moves with every ticket.

## What happened

On 2026-12-21 two dispatchers ran on consumer-b for most of a day.

1. **Throttling meant editing labels.** Twice that day nothing new was to start: at 14:45, and at
   17:45 with the weekly budget at 90 %. The only way was to take `ready-for-agent` off 14 and then 28
   tickets and to put it back later. The label is right for holding back *one* ticket. For a whole
   run it is noise in the tickets.
2. **A ticket could not be moved up.** One backend ticket held up 13 tickets in the app repo. It had
   no blocker of its own, but the dispatcher took five others before it. The app stood still for about
   three hours.
3. **Stopping meant a `kill`.** The runs are started by a Claude session, so there is no tab for a
   Ctrl-C. The pid came from a file the session had written for itself.

## What is there already

- **Pausing one ticket** is taking its label off (`notePaused`). Said once, takes no slot.
- **Ctrl-C or `kill`** stops a run after the round, with the normal ending and the command that picks
  it up again (`stoppedBy`). Sessions keep running, and nothing lands them.
- **The order at the start** is the order of the ids: `azelf run 43 12` starts 43 first. It cannot be
  changed later.
- **Every run names itself.** `azelf-run-<ticket>.lock` in the common git dir holds its pid, its start
  time and its command line (`claimOwner`), so a command can find the runs of a repo.

## Decisions

- **Commands find the run through its claims.** Read every `azelf-run-*.lock`, keep the holders that
  are running, group by holder (`byHolder`). One run: that one. Several: list them and ask for a ticket
  of the one that is meant (`azelf drain 41`). None: say so, exit 1.
- **A request is a file, not a signal.** `azelf-run-<pid>.…` in the common git dir, with the run's start
  time in it, so a later process with the same pid does not inherit it. The run removes its files with
  its claims, and a new run sweeps those of dead ones. A signal would have to wait while a gate runs
  anyway, and it would *end* a run whose azelf does not know it.
- **A run that is too old is told apart.** A dispatcher keeps the code it started with, and consumers
  update while one runs. A file it never reads would be a promise nobody keeps. So a claim says which
  requests its run reads, and the command refuses a run that does not name its own: stop it and start
  it again.
- **Read at the top of a round and again after a land**, before slots are given out. A land can take half
  an hour. That is also where the labels are read again (`readAgain`). Drain is asked once more before
  each new worktree, since one round can prep several.
- **"Started" means it has a worktree**, as for a paused ticket. A slice sent back after red gates or a
  BLOCK, one that waits on the DB lock and one whose session crashed all go on under a drain.
- **Neither command ends a session.**

### `azelf drain [<ticket>] [--off]`

Nothing new starts, what has started still lands, and then the run ends.

```
[round 31] draining — nothing new starts; #41, #43 go on, and the run ends when they are done
[round 31] 2 running · 3 queued · 4 blocked · 9 open — draining
…
── not started (7) ────────────────────────
  #44 #45 #46 #47 #48 #49 #50

  To pick the run up again:

    ./scripts/azelf run --auto -y 44 45 46 47 48 49 50
```

- It ends when no ticket with a worktree can go on: landed, or parked with nothing due. Exit 1, "work
  is left", or 0 when everything had started and landed.
- `--off` takes it back while the run is still going. After that, the resume command does.
- Under `--parent` no new child joins while it drains.
- No plan-level review at the end, as for any run that ends with work left. The resumed run reviews only
  what it lands itself. That gap exists today and stays.

### `azelf first <ticket…>`

The named tickets go to the front of the run's list, in the order given. What follows the list follows
them, without a rule of its own:

- **Starting:** next free slot. Slices that already have a worktree still come before them (`runnable`
  says why: one of them can hold the DB lock).
- **Landing:** first among those that are done (`landOrder`).
- **`exclusiveLockLabel`:** next one in the group.
- **The resume command** names them first, so a restart keeps the order. Under `--parent` it names no ids,
  and the order is lost.

Its open blockers in the run move up with it, before it. Otherwise the command would do nothing for a
blocked ticket. What cannot start is said, not forced:

```
[round 12] #27 goes first, after #21, which blocks it
[round 12] #30 goes first, but it is paused — no longer labelled ready-for-agent
```

A ticket the run does not have is refused: `first` changes the order, not the set. Each request is a
file of its own, written whole and renamed into place, read oldest first and then deleted.

### `azelf stop [<ticket>]`

What `kill` does today, without looking for the pid: SIGINT to the dispatcher, not to the wrapper. It
prints which run it stopped, that a gate or a land in progress is finished first, and that sessions
keep running with nothing to land them. It works for older runs too, since they know the signal.

## Phase 1 — find the run, and drain it (5394f76)

What the other two phases can use: `liveRuns()` and the claim's `reads` field are in
`scripts/slice-steer.ts`, `runMeant()` (the one run a command means, or the list) and
`refuseUnread()` in `slice-run.ts`. A request a later phase adds goes into `READS`.

- [x] 1a. `liveRuns()`: the running holders of this repo's claims, with their tickets. The claim gets a
  field with the requests its run reads. `parseOwner` accepts claims without it.
- [x] 1b. `azelf drain [<ticket>] [--off]` in `bin/azelf.ts`, `slice-run-usage.ts` and `slice-run.ts`,
  answered before any plan is loaded, like `--retry`.
- [x] 1c. The dispatcher reads it, starts no ticket without a worktree, says so once, says once when it is
  taken back, and marks the round line.
- [x] 1d. The ending: the stop, the `not started` list, the resume command, the exit code.
- [x] 1e. README and `agent/commands/azelf.md`: throttle with `drain`, not with labels.
- [x] 1f. Tests: a running slice lands and a ready one does not start; a slice sent back after red gates
  still gets its session; a drain set during a land holds back the start after it; `--off`; two runs in
  one repo; a claim without the new field is refused; a leftover file of a dead run does nothing.

## Phase 2 — move a ticket up (67690f2)

What Phase 3 can use: `runMeant()` takes the tickets a command names, none, one or several, and
`dropRequests()` removes every request of a run when it ends.

The list was not enough in one place. Two tickets with `exclusiveLockLabel` can both have a
worktree, and the first of them in the list has the group's slot. A move would have given the slot
to the other one and started it beside a session that still works, so the one in flight keeps it.

A request can also come where the list has been used already. While a worktree is made, the slots
still free are given out again in the same round, because `--once` has no other. And the resume command
reads the requests before it is printed: a stop over a broken base prints it right after a land.

- [x] 2a. `azelf first <ticket…>`, with 1a's way to find the run. All tickets must be in the same run.
- [x] 2b. The dispatcher moves them and their open blockers to the front of `tickets`, and says it.
- [x] 2c. README and `agent/commands/azelf.md`.
- [x] 2d. Tests: it takes the next slot before an earlier ticket; a blocker moves up with it; a slice with a
  worktree still goes before it; it lands first when two are done; the resume command keeps the order; a
  paused one is said and not started; a ticket outside the run is refused.

## Phase 3 — stop (e41a2cc)

What a signal does to a run did not change, and one part of it is worth knowing. A SIGINT to the
dispatcher alone is seen when the round next waits, not when the land it came during is over. So the
round still gives out the slot that land freed, and opens a session just before the run stops. The
command says so. `azelf drain` before `azelf stop` prevents it: the drain is read right after the land.

- [x] 3a. `azelf stop [<ticket>]`, with 1a's way to find the run.
- [x] 3b. README and `agent/commands/azelf.md`: a session that started a run in the background ends it
  with this, not with a pid it wrote down.
- [x] 3c. Tests: the run ends with its normal ending and exit 130; its claims are gone; with two runs only
  the one that is meant ends.

## Order and cost

Phase 1 first, because the other two use its way to find the run. Then 2, then 3. One ticket and one
commit each, one after the other: all three change `slice-run.ts`. Phase 3 is the smallest.

## Not in this plan

- **Tickets another repo waits for go first on their own.** It would have prevented the three hours in
  point 2 without anyone watching. It is the next decision on the list, and it can use the same
  reordering as `first`.
- **A pause command per ticket.** The label does that, and it is visible on the ticket.
- **Changing `--max` while a run goes.** `drain` covers the two cases that came up. For fewer sessions,
  drain and start again with a lower `--max`.
- **Adding a ticket to a running run.** `--parent` does that for one parent.
- **Draining by itself**, at a budget or a time of day.
