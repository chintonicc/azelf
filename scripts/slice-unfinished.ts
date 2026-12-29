/**
 * How many sessions of a slice in a row brought it no further, in two counts that
 * have nothing to do with each other:
 *  - those that ended by themselves with exit code 0: not marked done, not handed
 *    over, no new commit. Such a session had red gates, most likely, and the next
 *    one meets the same gates.
 *  - those whose agent crashed after it had come up, with no new commit since the
 *    crash before.
 *
 * slice-session.sh counts them (`count_unfinished` and `count_crash` there say what
 * counts), since only it knows the exit code and what the session found. The
 * dispatcher parks the slice on either count.
 *
 * In the worktree's own git dir, as the record of slice-start.ts is, so the counts
 * go with the worktree and outlive a dispatcher. The first two lines of both are the
 * count, and the commit the last of those sessions ended at.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { inGitDir } from "./slice-effort";

const UNFINISHED = "azelf-unfinished";
const CRASHES = "azelf-crashes";

/** With this many the slice is parked. */
export const MAX_UNFINISHED = 2;
export const MAX_CRASHES = 3;

function read(
  worktree: string,
  record: string,
): { path: string; lines: string[] } | null {
  try {
    const path = inGitDir(worktree, record);
    return path
      ? { path, lines: readFileSync(path, "utf8").split("\n") }
      : null;
  } catch {
    return null;
  }
}

function setCount(worktree: string, record: string, count: number): void {
  const now = read(worktree, record);
  if (!now) return;
  writeFileSync(now.path, [`${count}`, ...now.lines.slice(1)].join("\n"));
}

export const unfinishedSessions = (worktree: string): number =>
  Number(read(worktree, UNFINISHED)?.lines[0]) || 0;

/**
 * Count from zero again. The record stays, because it is also what tells the next
 * session that the last one left without finishing.
 */
export const restartUnfinishedCount = (worktree: string): void =>
  setCount(worktree, UNFINISHED, 0);

export type Crashes = {
  /** In a row, with no new commit in between. */
  count: number;
  /** Of the last one: its agent's exit code, and how many ms it had been open. */
  code: number;
  lastedMs: number;
  /** When that was. No two crashes of a slice have the same. */
  endedAt: number;
};

/** The crashes of this slice, or null when there was none since it last got further. */
export function crashesOf(worktree: string): Crashes | null {
  const lines = read(worktree, CRASHES)?.lines ?? [];
  const [count, , code, lasted, ended] = lines.map(Number);
  // A record that is only half written has no last line yet.
  if (count === undefined || !code || !ended) return null;
  return {
    count: count || 0,
    code,
    lastedMs: (lasted ?? 0) * 1000,
    endedAt: ended * 1000,
  };
}

export const setCrashCount = (worktree: string, count: number): void =>
  setCount(worktree, CRASHES, count);

/** How the agent ended, to follow "its agent ". `lasted` is `lastedMs` in words. */
export function howItCrashed({ code }: Crashes, lasted: string): string {
  const signal = Object.entries(constants.signals).find(
    ([, n]) => n === code - 128,
  )?.[0];
  if (!signal) return `ended with exit code ${code} after ${lasted}`;
  return `was ended by ${signal} (exit code ${code}) after ${lasted}${
    signal === "SIGKILL" ? ", as the system does when memory runs out" : ""
  }`;
}
