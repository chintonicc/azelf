/**
 * The reports of a slice's sessions, from the markers they are written into to
 * the comment that closes the ticket.
 *
 *   bun slice-report.ts keep <worktree> <marker>...    before a marker is deleted
 *   bun slice-report.ts earlier <worktree>             the kept ones, to read
 *   bun slice-report.ts close <worktree> <comment>     what joins the close comment
 *
 * A session's report is in the marker it finished with. A slice that goes back
 * to a session loses its markers, and with them went the report: "still to do
 * by a person: rotate the key" was gone from a ticket that closed. So whoever
 * deletes such a marker keeps its report first, and the land posts them all.
 *
 * Kept in the worktree's own git dir, as the base records of slice-run.ts are:
 * git shows no file there, a session's `git clean` does not reach it, and it
 * goes with the worktree.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One JSON object per line, oldest first. slice-session.sh and slice-done.sh ask if it is there. */
const STORE = "azelf-reports";
const DONE_MARKER = ".slice-ready-to-land";

/** A session's report, and the head it finished at, which is what names it. */
type Report = { head: string; text: string };

/** GitHub refuses a longer comment, and then the ticket would stay open. */
const GITHUB_MAX = 65_536;
/**
 * Room for what joins the comment later: the line with the landed SHAs, and the
 * dispatcher's when it closes the ticket on a later round.
 */
const SPARE = 1_000;

const HEADING = "## Report\n\n";

function storePath(worktree: string): string {
  const r = spawnSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-path", STORE],
    { cwd: worktree, encoding: "utf8" },
  );
  const path = r.status === 0 ? r.stdout.trim() : "";
  if (!path) {
    throw new Error(
      r.stderr?.trim() || `git could not name ${worktree}'s git dir`,
    );
  }
  return path;
}

function keptIn(store: string): Report[] {
  if (!existsSync(store)) return [];
  return readFileSync(store, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return line ? [JSON.parse(line) as Report] : [];
      } catch {
        // A line cut off by a full disk or a kill; the others still count.
        return [];
      }
    });
}

/**
 * The report in a marker, or null. slice-done.sh writes the pid, the head, a
 * blank line and the report; slice-finished.sh the head, the kind, a blank line
 * and the report. A `--stuck` one is not used: it says what was in the way, not
 * what lands.
 */
function reportIn(worktree: string, marker: string): Report | null {
  const path = join(worktree, marker);
  if (!existsSync(path)) return null;
  const [first = "", second = "", , ...rest] = readFileSync(path, "utf8").split(
    "\n",
  );
  const text = rest.join("\n").trimEnd();
  if (!text) return null;
  if (marker === DONE_MARKER) return { head: second.trim(), text };
  return second.trim() === "finished" ? { head: first.trim(), text } : null;
}

/**
 * Keep what these markers say, before the caller deletes them. The same report
 * twice in a row is kept once, so a caller that was cut off can run again.
 */
export function keepReports(worktree: string, markers: string[]): void {
  for (const marker of markers) {
    const said = reportIn(worktree, marker);
    if (!said) continue;
    const store = storePath(worktree);
    const last = keptIn(store).pop();
    if (last?.head === said.head && last.text === said.text) continue;
    appendFileSync(store, `${JSON.stringify(said)}\n`);
  }
}

const session = (r: Report) =>
  `the session that finished at \`${r.head.slice(0, 7) || "?"}\``;
const earlierHeading = (r: Report) =>
  `### From ${session(r)}, before the slice went back\n\n`;

/**
 * Above the text and not after it: a cut inside a code block leaves the block
 * open, and a line at the end would be part of it.
 */
const cutLine = (kept: number, of: number) =>
  `_Cut to its first ${kept} of ${of} characters: GitHub takes no more than ${GITHUB_MAX} in a comment._\n\n`;

function fit(text: string, room: number): string {
  if (text.length <= room) return text;
  const kept = text
    .slice(0, Math.max(0, room - cutLine(text.length, text.length).length))
    // Half of a character that takes two units.
    .replace(/[\uD800-\uDBFF]$/, "");
  return cutLine(kept.length, text.length) + kept;
}

/**
 * The part of the close comment with the reports, or "" without any. One report
 * of the session that lands stands alone under the heading; as soon as there is
 * an earlier one, each says which session it is from.
 */
function closeText(worktree: string, beside: number): string {
  const kept = existsSync(worktree) ? keptIn(storePath(worktree)) : [];
  const last = reportIn(worktree, DONE_MARKER);
  // Kept by a start that failed before it deleted the marker.
  const newest = kept.at(-1);
  if (last && newest?.head === last.head && newest.text === last.text) {
    kept.pop();
  }
  const parts = kept.map((r) => ({
    heading: earlierHeading(r),
    text: r.text,
  }));
  if (last) {
    parts.push({
      heading: kept.length ? `### From ${session(last)}\n\n` : "",
      text: last.text,
    });
  }
  if (!parts.length) return "";

  let left = GITHUB_MAX - SPARE - beside - HEADING.length;
  for (const p of parts) left -= p.heading.length + 2;
  // The shortest first, each with an even share of what is left: only a report
  // that is longer than its share is cut, and none pushes another one out.
  const byLength = [...parts].sort((a, b) => a.text.length - b.text.length);
  for (const [i, p] of byLength.entries()) {
    p.text = fit(p.text, Math.floor(left / (byLength.length - i)));
    left -= p.text.length;
  }
  return `${HEADING}${parts.map((p) => p.heading + p.text).join("\n\n")}\n`;
}

function cli([verb, worktree, ...rest]: string[]): number {
  if (verb === "keep" && worktree && rest.length) {
    keepReports(worktree, rest);
    return 0;
  }
  if (verb === "earlier" && worktree && !rest.length) {
    process.stdout.write(
      keptIn(storePath(worktree))
        .map((r) => `${earlierHeading(r)}${r.text}\n`)
        .join("\n"),
    );
    return 0;
  }
  if (verb === "close" && worktree && rest.length === 1) {
    process.stdout.write(closeText(worktree, (rest[0] as string).length));
    return 0;
  }
  console.error("usage: slice-report.ts keep <worktree> <marker>...");
  console.error("       slice-report.ts earlier <worktree>");
  console.error("       slice-report.ts close <worktree> <close comment>");
  return 64;
}

// exitCode and not exit(): a long report on a pipe is still being written.
if (import.meta.main) process.exitCode = cli(process.argv.slice(2));
