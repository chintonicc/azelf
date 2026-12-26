/**
 * The session's report as the comment that closes its ticket holds it: under a
 * heading, and cut to what GitHub takes beside the rest of that comment.
 *
 *   printf '%s\n' "$report" | bun slice-report.ts "$close_comment"
 *
 * Asked by slice-land.sh. In TypeScript because the cut counts characters, and
 * what bash counts depends on the locale.
 */

import { readFileSync } from "node:fs";

/** GitHub refuses a longer comment, and then the ticket would stay open. */
const GITHUB_MAX = 65_536;
/**
 * Room for what joins the comment later: the line with the landed SHAs, and the
 * dispatcher's when it closes the ticket on a later round.
 */
const SPARE = 1_000;

const HEADING = "## Report\n\n";
const beside = process.argv[2] ?? "";
const report = readFileSync(0, "utf8").trimEnd();
const room = GITHUB_MAX - SPARE - beside.length - HEADING.length;

/**
 * Above the text and not after it: a cut inside a code block leaves the block
 * open, and a line at the end would be part of it.
 */
const cutLine = (kept: number) =>
  `_Cut to its first ${kept} of ${report.length} characters: GitHub takes no more than ${GITHUB_MAX} in a comment._\n\n`;

let text = report;
if (report.length > room) {
  const kept = report
    .slice(0, Math.max(0, room - cutLine(report.length).length))
    // Half of a character that takes two units.
    .replace(/[\uD800-\uDBFF]$/, "");
  text = cutLine(kept.length) + kept;
}
process.stdout.write(`${HEADING}${text}\n`);
