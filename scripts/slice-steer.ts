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
 *   azelf-run-<pid>.drain                there while the run is to drain
 *   azelf-run-<pid>.first-<ms>-<asker>   one per `azelf first`, gone once read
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
export const READS = ["drain", "first"];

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

/** A request's file name: the run's pid, and for `first` when and by whom. */
const REQUEST = /^azelf-run-([0-9]+)\.(?:drain|first-([0-9]+)-([0-9]+))$/;

/**
 * Written aside and renamed into place, so a run that looks at this moment does
 * not read half a file. The name it has until then is no `REQUEST`.
 */
function writeWhole(path: string, lines: string[]): void {
  const mine = `${path}.${process.pid}`;
  writeFileSync(mine, `${lines.join("\n")}\n`);
  renameSync(mine, path);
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

export function askToDrain(commonDir: string, run: Owner): void {
  writeWhole(drainFile(commonDir, run.pid), [run.started]);
}

export function takeDrainBack(commonDir: string, pid: number): void {
  rmSync(drainFile(commonDir, pid), { force: true });
}

/**
 * Ask this run to put `ids` first, in this order. A file of its own for each
 * request, so two that come between two looks are both read.
 */
export function askFirst(
  commonDir: string,
  run: Owner,
  ids: TicketId[],
  now = Date.now(),
): void {
  const name = `azelf-run-${run.pid}.first-${now}-${process.pid}`;
  writeWhole(join(commonDir, name), [run.started, ...ids]);
}

/**
 * What `azelf first` asked of this run since the last look, the oldest request
 * first. Each is deleted as it is read. So is one with another start time: no
 * other process has this pid now, so the run it was meant for is gone.
 */
export function takeFirsts(commonDir: string, run: Owner): TicketId[][] {
  const mine = readdirSync(commonDir).flatMap((name) => {
    const [, pid, at, by] = REQUEST.exec(name) ?? [];
    return at !== undefined && Number(pid) === run.pid
      ? [{ path: join(commonDir, name), at: Number(at), by: Number(by) }]
      : [];
  });
  mine.sort((a, b) => a.at - b.at || a.by - b.by);
  return mine.flatMap(({ path }) => {
    let lines: string[];
    try {
      lines = readFileSync(path, "utf8").trimEnd().split("\n");
    } catch {
      return [];
    }
    rmSync(path, { force: true });
    const [started, ...ids] = lines;
    return started === run.started ? [ids] : [];
  });
}

/** Every request left for `pid`: a run takes them with it when it ends. */
export function dropRequests(commonDir: string, pid: number): void {
  for (const name of readdirSync(commonDir)) {
    if (Number(REQUEST.exec(name)?.[1]) === pid) {
      rmSync(join(commonDir, name), { force: true });
    }
  }
}

/**
 * At a run's start, before its first claim: the requests of runs that are gone,
 * and those under this process's own pid, which can only be an earlier run's. A
 * run takes its files with it when it ends, so these are from runs that were
 * killed.
 */
export function sweepRequests(commonDir: string): void {
  dropRequests(commonDir, process.pid);
  for (const name of readdirSync(commonDir)) {
    const m = REQUEST.exec(name);
    if (!m) continue;
    const path = join(commonDir, name);
    let started: string;
    try {
      started = readFileSync(path, "utf8").split("\n")[0] ?? "";
    } catch {
      continue;
    }
    if (!isRunning({ pid: Number(m[1]), started, label: "", since: "" })) {
      rmSync(path, { force: true });
    }
  }
}
