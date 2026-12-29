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

import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { inGitDir } from "./slice-effort";

const RECORD = "azelf-start";

export type Start =
  /** It has claimed the slice, and its agent is not open yet. */
  | { state: "starting" }
  /** Its agent was opened a moment ago, and may still turn out not to run. */
  | { state: "opening" }
  /** Its agent came up, whatever became of it. */
  | { state: "open" }
  /**
   * It ended before that, `by` an error of slice-session.sh or of an agent that
   * did not stay open. `code` is null when the script could not tell, and `said`
   * is the end of its error output, one entry per line.
   */
  | {
      state: "failed";
      by: "script" | "agent";
      code: number | null;
      said: string[];
    };

/**
 * How long after the time in an `open <time>` record it counts. An agent that
 * ended with an error just before it is still being written down then.
 */
const SETTLE_MS = 5_000;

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
  const opened = /^open ([0-9]+)$/.exec(first);
  if (opened) {
    const upAt = Number(opened[1]) * 1000 + SETTLE_MS;
    return { state: Date.now() < upAt ? "opening" : "open" };
  }
  const failed = /^(failed|agent) ([0-9]+)$/.exec(first);
  if (!failed) return null;
  return {
    state: "failed",
    by: failed[1] === "agent" ? "agent" : "script",
    // bash 3.2 has lost the code after an unbound variable, and says 0.
    code: Number(failed[2]) || null,
    said: rest.filter((l) => l.trim()),
  };
}

/** When the agent of the last start ended with exit code 0, in ms, or null. */
export function endedWellAt(worktree: string): number | null {
  try {
    const path = inGitDir(worktree, RECORD);
    if (!path || !/^open\n0\n/.test(readFileSync(path, "utf8"))) return null;
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** Before a launch, so that what is read after it is that launch's. */
export function forgetStart(worktree: string): void {
  const path = inGitDir(worktree, RECORD);
  if (path) rmSync(path, { force: true });
}

/** How a start that did not come up ended, to follow "launched … ago, and ". */
export function howItEnded(start: Start | null): string {
  if (start?.state === "failed" && start.by === "agent") {
    // What a shell says for a command it cannot execute, or cannot find.
    return start.code === 126 || start.code === 127
      ? `its agent's command could not be run (exit code ${start.code})`
      : `its agent ended with exit code ${start.code} as soon as it was opened`;
  }
  if (start?.state === "failed") {
    return `slice-session.sh ended ${
      start.code === null ? "with an error" : `with exit code ${start.code}`
    } before its agent was open`;
  }
  return start?.state === "starting"
    ? "slice-session.sh was gone before its agent was open"
    : "no session has started";
}

/**
 * The end of what the last failed prep of a ticket printed as errors, one entry
 * per line. Reading it removes it. slice-session.sh writes it for a prep of
 * the dispatcher's, in the git dir all worktrees share: the prep's own worktree
 * is removed.
 */
export function prepSaid(commonDir: string, ticket: string): string[] {
  const path = join(commonDir, `azelf-prep-${ticket}`);
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim());
  } catch {
    return [];
  } finally {
    rmSync(path, { force: true });
  }
}
