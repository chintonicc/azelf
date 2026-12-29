/**
 * How many sessions of a slice in a row ended by themselves and brought it no
 * further: exit code 0, not marked done, not handed over, no new commit.
 *
 * slice-session.sh counts them (`count_unfinished` there says what counts), since
 * only it knows the exit code and what the session found. The dispatcher parks the
 * slice on the count: such a session had red gates, most likely, and the next one
 * meets the same gates.
 *
 * In the worktree's own git dir, as the record of slice-start.ts is, so the count
 * goes with the worktree and outlives a dispatcher. Two lines: the count, and the
 * commit the last of those sessions ended at.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { inGitDir } from "./slice-effort";

const RECORD = "azelf-unfinished";

/** With this many the slice is parked. */
export const MAX_UNFINISHED = 2;

function read(worktree: string): { path: string; lines: string[] } | null {
  try {
    const path = inGitDir(worktree, RECORD);
    return path
      ? { path, lines: readFileSync(path, "utf8").split("\n") }
      : null;
  } catch {
    return null;
  }
}

export const unfinishedSessions = (worktree: string): number =>
  Number(read(worktree)?.lines[0]) || 0;

/**
 * Count from zero again. The record stays, because it is also what tells the next
 * session that the last one left without finishing.
 */
export function restartUnfinishedCount(worktree: string): void {
  const record = read(worktree);
  if (!record) return;
  writeFileSync(record.path, ["0", ...record.lines.slice(1)].join("\n"));
}
