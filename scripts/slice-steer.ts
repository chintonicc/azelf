/**
 * Reaching a run that is going, from another process: which runs there are,
 * and the requests left for one. The command side and the dispatcher's side
 * are both in slice-run.ts; what they share is here.
 *
 * WHY THIS EXISTS
 * ---------------
 * On consumer-b nothing new was to start, twice in one day. The only way was to
 * take the ready label off 14 and then 28 tickets and to put it back later, or
 * to kill the run, and then nothing landed the sessions that still worked.
 *
 * FINDING THE RUN
 * ---------------
 * A run holds `azelf-run-<ticket>.lock` in the common git dir for each of its
 * tickets (`claimTickets`), with its pid, its start time and its command line.
 * So the runs of a repo are the holders of those claims that are running.
 *
 * A REQUEST IS A FILE
 * -------------------
 * Not a signal: a signal waits while a gate runs anyway, and it would END a run
 * whose azelf does not know it. The file is named after the run's pid and holds
 * the run's start time, so a later process that draws the same pid does not
 * inherit it.
 *
 * A run keeps the code it started with, and azelf is updated while runs go. A
 * file that run never reads would be a promise nobody keeps, so a claim says
 * which requests its run reads (`reads`), and a command refuses a run that does
 * not name its own.
 */

import {
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Owner, isRunning, readOwner } from "./slice-lock";
import { type TicketId, compareIds } from "./slice-tracker";

/** The requests this azelf's dispatcher reads, as its claims name them. */
export const READS = ["drain"];

/** A dispatcher that is going, and every ticket it holds, in ticket order. */
export type Run = { owner: Owner; ids: TicketId[] };

/**
 * The runs of the repo whose common git dir this is, the oldest first. A claim
 * that names nobody, or a process that is gone, is no run. A lock being taken or
 * released has a longer name for that moment (`aside` in slice-lock.ts), and
 * is not read.
 */
export function liveRuns(commonDir: string): Run[] {
  const runs: Run[] = [];
  for (const name of readdirSync(commonDir)) {
    const id = /^azelf-run-(.+)\.lock$/.exec(name)?.[1];
    if (id === undefined) continue;
    const owner = readOwner(join(commonDir, name));
    if (!owner) continue;
    const known = runs.find(
      (r) => r.owner.pid === owner.pid && r.owner.since === owner.since,
    );
    if (known) known.ids.push(id);
    else runs.push({ owner, ids: [id] });
  }
  return runs
    .filter((r) => isRunning(r.owner))
    .map((r) => ({ ...r, ids: r.ids.sort(compareIds) }))
    .sort((a, b) => a.owner.since.localeCompare(b.owner.since));
}

const drainFile = (commonDir: string, pid: number) =>
  join(commonDir, `azelf-run-${pid}.drain`);

/** Is this run asked to drain? Another run's file, or a dead one's, is not. */
export function drainAsked(commonDir: string, run: Owner): boolean {
  try {
    const text = readFileSync(drainFile(commonDir, run.pid), "utf8");
    return text === `${run.started}\n`;
  } catch {
    return false;
  }
}

/**
 * Written aside and renamed into place, so a run that looks at this moment does
 * not read half a file and take the drain for one that was taken back.
 */
export function askToDrain(commonDir: string, run: Owner): void {
  const path = drainFile(commonDir, run.pid);
  const mine = `${path}.${process.pid}`;
  writeFileSync(mine, `${run.started}\n`);
  renameSync(mine, path);
}

export function takeDrainBack(commonDir: string, pid: number): void {
  rmSync(drainFile(commonDir, pid), { force: true });
}

/**
 * At a run's start, before its first claim: the requests of runs that are gone,
 * and one under this process's own pid, which can only be an earlier run's. A run
 * takes its file with it when it ends, so these are from runs that were killed.
 */
export function sweepRequests(commonDir: string): void {
  for (const name of readdirSync(commonDir)) {
    const m = /^azelf-run-([0-9]+)\.drain$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    let started: string;
    try {
      started = readFileSync(join(commonDir, name), "utf8").trim();
    } catch {
      continue;
    }
    if (
      pid === process.pid ||
      !isRunning({ pid, started, label: "", since: "" })
    ) {
      takeDrainBack(commonDir, pid);
    }
  }
}
