/**
 * What the last start of a slice's session left behind: whether it got as far as
 * its agent, and if not, why.
 *
 * slice-session.sh writes it (`record_start`), and the dispatcher reads it when a
 * session it launched is not there. Before this, the reason stood in the tab
 * alone, and the dispatcher opened another tab every two minutes.
 *
 * In the worktree's own git dir, as the records of slice-report.ts are: git shows
 * no file there, a session's `git clean` does not reach it, and it goes with the
 * worktree.
 */

import { readFileSync, rmSync } from "node:fs";
import { inGitDir } from "./slice-effort";

const RECORD = "azelf-start";

export type Start =
  /** It has claimed the slice, and its agent is not open yet. */
  | { state: "starting" }
  /** Its agent was started, whatever became of it. */
  | { state: "open" }
  /**
   * It ended before that. `code` is null when the script could not tell, and
   * `said` is the end of its error output, one entry per line.
   */
  | { state: "failed"; code: number | null; said: string[] };

/**
 * The record of the last start, or null: none since `forgetStart`, or one by a
 * slice-session.sh from before the record. A worktree can have such a copy.
 */
export function lastStart(worktree: string): Start | null {
  let text: string;
  try {
    const path = inGitDir(worktree, RECORD);
    if (!path) return null;
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const [first = "", ...rest] = text.split("\n");
  if (first === "starting" || first === "open") return { state: first };
  const failed = /^failed ([0-9]+)$/.exec(first);
  if (!failed) return null;
  return {
    state: "failed",
    // bash 3.2 has lost the code after an unbound variable, and says 0.
    code: Number(failed[1]) || null,
    said: rest.filter((l) => l.trim()),
  };
}

/** Before a launch, so that what is read after it is that launch's. */
export function forgetStart(worktree: string): void {
  const path = inGitDir(worktree, RECORD);
  if (path) rmSync(path, { force: true });
}

/** How a start that did not come up ended, to follow "launched … ago, and ". */
export function howItEnded(start: Start | null): string {
  if (start?.state === "failed") {
    return `slice-session.sh ended ${
      start.code === null ? "with an error" : `with exit code ${start.code}`
    } before its agent was open`;
  }
  return start?.state === "starting"
    ? "slice-session.sh was gone before its agent was open"
    : "no session has started";
}
