/**
 * The effort level of a ticket's sessions (`effort` in slice.config.ts): which
 * one, for how long, and what each cost.
 *
 * THE LEVEL
 * ---------
 * A label `effort:<level>` on the ticket, else the config's default, decided when
 * the slice starts. From then on it is kept with the worktree and not decided
 * again: a session that replaces one after a crash, an API error, a wait for the
 * DB lock or red gates gets the level it had, whichever dispatcher starts it. Only a
 * review's BLOCK moves it, one level up, because that alone says something about
 * how the ticket was worked on. A label is raised too: it was a guess about the
 * ticket, and the BLOCK is a fact.
 *
 * THE RECORD
 * ----------
 * One line per slice in `.slice-reviews/effort.tsv` of the main checkout, written
 * when a run lands or parks it. It is there to compare the levels: does a ticket on
 * `medium` use fewer tokens with every repeat counted in, and how many more of
 * them does a review send back? So the tokens are those of all the slice's
 * sessions, and a slice that parks and lands later is one line, not two.
 *
 * Nothing here may hold up a land. What cannot be read is an empty column.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { EFFORTS, type Effort, isEffort } from "./slice-agent";
import { acquire, release } from "./slice-lock";
import type { TicketTokens } from "./slice-transcript";

// ─── which level ──────────────────────────────────────────────────────────

const LABEL = "effort:";

/** What the ticket's `effort:` labels say after the colon, levels or not. */
export const effortWords = (labels: string[]): string[] =>
  labels
    .filter((l) => l.startsWith(LABEL))
    .map((l) => l.slice(LABEL.length).trim());

export type Decided = {
  level: Effort;
  from: "default" | "label";
  /** What is odd about the labels, for the run to say, or null. */
  odd: string | null;
};

/** The level a ticket with these `effort:` labels starts at. */
export function decideEffort(words: string[], fallback: Effort): Decided {
  const levels = EFFORTS.filter((e) => words.includes(e));
  const highest = levels[levels.length - 1];
  const unknown = words.filter((w) => !isEffort(w));
  const names = (list: string[]) => list.map((w) => LABEL + w).join(", ");
  const odd = [
    ...(levels.length > 1
      ? [`it carries ${names(levels)}, and the highest one counts`]
      : []),
    ...(unknown.length
      ? [
          `${names(unknown)} names no level (they are ${EFFORTS.join(", ")})${
            highest ? "" : ", so the default counts"
          }`,
        ]
      : []),
  ].join("; ");
  return {
    level: highest ?? fallback,
    from: highest ? "label" : "default",
    odd: odd || null,
  };
}

/** One level more after a BLOCK. It ends at `xhigh`, and `max` stays `max`. */
export function oneUp(level: Effort): Effort {
  if (level === "xhigh" || level === "max") return level;
  return EFFORTS[EFFORTS.indexOf(level) + 1] as Effort;
}

// ─── kept with the worktree ───────────────────────────────────────────────

export type Kept = {
  /** What the first session ran at, and why. */
  first: Effort;
  from: "default" | "label";
  /** What the next one runs at. */
  level: Effort;
  /** How often a review's BLOCK sent the slice back to a session. */
  sentBack: number;
  /** The BLOCK it was last raised for, so that one raises it once. */
  raisedFor?: string;
};

export const freshlyKept = (d: Pick<Decided, "level" | "from">): Kept => ({
  first: d.level,
  from: d.from,
  level: d.level,
  sentBack: 0,
});

/**
 * In the worktree's own git dir, as the records of slice-report.ts are: git shows
 * no file there, a session's `git clean` does not reach it, and it goes with the
 * worktree.
 */
const KEPT = "azelf-effort";
/** Seconds since the epoch, written by slice-session.sh at the first launch. */
const FIRST_START = "azelf-first-start";

export function inGitDir(worktree: string, name: string): string | null {
  const r = spawnSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-path", name],
    { cwd: worktree, encoding: "utf8" },
  );
  return (r.status === 0 && r.stdout.trim()) || null;
}

/** What is kept for this worktree, or null: nothing yet, or nothing readable. */
export function readKept(worktree: string): Kept | null {
  try {
    const path = inGitDir(worktree, KEPT);
    if (!path) return null;
    const k = JSON.parse(readFileSync(path, "utf8")) as Kept | null;
    return k &&
      isEffort(k.first) &&
      isEffort(k.level) &&
      (k.from === "default" || k.from === "label") &&
      Number.isInteger(k.sentBack)
      ? k
      : null;
  } catch {
    return null;
  }
}

/** Throws when it cannot be written. */
export function writeKept(worktree: string, kept: Kept): void {
  const path = inGitDir(worktree, KEPT);
  if (!path) throw new Error(`git could not name ${worktree}'s git dir`);
  writeFileSync(path, `${JSON.stringify(kept)}\n`);
}

/** After this BLOCK. The same one again, for a second `azelf relaunch`, does nothing. */
export const raisedAfter = (kept: Kept, block: string): Kept =>
  kept.raisedFor === block
    ? kept
    : {
        ...kept,
        level: oneUp(kept.level),
        sentBack: kept.sentBack + 1,
        raisedFor: block,
      };

/** Where a kept level comes from, in words. */
export function whence(kept: Kept): string {
  if (kept.sentBack === 0) return kept.from;
  const blocks = kept.sentBack === 1 ? "a BLOCK" : `${kept.sentBack} BLOCKs`;
  return kept.level === kept.first
    ? `${kept.from}, not raised any further after ${blocks}`
    : `raised after ${blocks}, from ${kept.first}, the ${kept.from}`;
}

// ─── the record ───────────────────────────────────────────────────────────

const COLUMNS = [
  "date",
  "ticket",
  "outcome",
  "first_level",
  "last_level",
  "from",
  "sent_back",
  "minutes",
  "session_output_tokens",
  "session_input_tokens",
  "review_output_tokens",
  "review_input_tokens",
] as const;
const HEADER = COLUMNS.join("\t");
const TICKET = COLUMNS.indexOf("ticket");
const OUTCOME = COLUMNS.indexOf("outcome");

export type Row = {
  ticket: string;
  outcome: "landed" | "parked";
  cells: string[];
};

/** Read before a land, which removes the worktree and what is kept with it. */
export function effortRow(
  ticket: string,
  outcome: Row["outcome"],
  worktree: string,
  tokens: TicketTokens,
): Row {
  const kept = readKept(worktree);
  let minutes = "";
  try {
    const path = inGitDir(worktree, FIRST_START);
    const at = path ? Number(readFileSync(path, "utf8").trim()) : 0;
    if (at > 0) minutes = String(Math.round((Date.now() / 1000 - at) / 60));
  } catch {
    // No session has started since the config has `effort`.
  }
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return {
    ticket,
    outcome,
    cells: [
      `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`,
      ticket,
      outcome,
      kept?.first ?? "",
      kept?.level ?? "",
      kept?.from ?? "",
      String(kept?.sentBack ?? ""),
      minutes,
      ...[tokens.sessions, tokens.reviews].flatMap((t) => [
        String(t?.output ?? ""),
        String(t?.input ?? ""),
      ]),
    ],
  };
}

/**
 * Adds the row, in place of an earlier `parked` one of the same ticket. With
 * `finishing`, a land that an earlier process pushed, a ticket whose line says
 * `landed` already keeps it: that process wrote it with the worktree still there.
 *
 * Under a lock and by a rename, because two runs on one checkout share the file.
 * Throws when it cannot be written.
 */
export function addRow(path: string, row: Row, finishing = false): void {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const { ok } = acquire(lock, {
    pid: process.pid,
    label: `ticket ${row.ticket}`,
    waitMs: 5_000,
    pollMs: 50,
  });
  if (!ok) throw new Error(`${lock} is held by another run`);
  try {
    const lines = existsSync(path)
      ? readFileSync(path, "utf8")
          .split("\n")
          .filter((l) => l && l !== HEADER)
      : [];
    const outcomeOf = (l: string): string | null => {
      const cells = l.split("\t");
      return cells[TICKET] === row.ticket ? cells[OUTCOME] ?? "" : null;
    };
    if (finishing && lines.some((l) => outcomeOf(l) === "landed")) return;
    const next = `${path}.${process.pid}`;
    writeFileSync(
      next,
      `${[
        HEADER,
        ...lines.filter((l) => outcomeOf(l) !== "parked"),
        row.cells.join("\t"),
      ].join("\n")}\n`,
    );
    renameSync(next, path);
  } finally {
    release(lock, process.pid);
  }
}
