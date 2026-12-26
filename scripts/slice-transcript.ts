/**
 * Did a session end its turn on an API error? Read from Claude Code's own
 * transcript, the JSONL file it writes per session under `~/.claude/projects/`.
 *
 * WHAT SUCH AN ENTRY LOOKS LIKE
 * -----------------------------
 * Read on 2026-12-26 in 21 real transcripts of Claude Code 2.1.330 to 2.1.345,
 * with about 50 such entries. The error is a line of its own, shaped like an
 * answer, with nothing the model said in it:
 *
 *   {"type":"assistant","isSidechain":false,"timestamp":"2026-12-09T22:30:58.668Z",
 *    "message":{"model":"<synthetic>","role":"assistant","content":[{"type":"text",
 *      "text":"API Error: Your computer went to sleep mid-response. The response
 *              above may be incomplete."}], …},
 *    "apiError":"computer_slept","error":"server_error","isApiErrorMessage":true, …}
 *
 * `isApiErrorMessage: true` at the TOP LEVEL of an assistant entry whose model is
 * `<synthetic>` is what identifies it. The words are not: a session that reads
 * this file, or a ticket about it, has them in its transcript too, but inside a
 * string of a `user` entry or of an entry with a real model.
 *
 * `error` is the class. Every cut or unreachable connection had `server_error`
 * (`apiError` was `computer_slept`, `connection_failed`, `stream_idle_timeout`
 * or `no_response`). A reached usage limit had `rate_limit`, and a text that
 * does not start with "API Error". Those two are all that was seen.
 *
 * WHAT "LAST" MEANS
 * -----------------
 * The error is hardly ever the last line of the file. Claude Code goes on writing
 * lines that are not the conversation: `last-prompt`, `mode`, `cost-state`,
 * `data-flow-records`, `file-history-snapshot`, a `system` entry with its own
 * summary for whoever comes back. So the last `user` or `assistant` entry counts,
 * and three lines after the error say that the session goes on without anyone: a
 * `user` or `assistant` entry (a background task that ended wakes it), an
 * `api-request` (it asks again by itself, seen three times), and a `system` entry
 * of subtype `api_error`, which it writes while it retries.
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export type ApiError = {
  /** When it was written, in ms since the epoch. */
  at: number;
  /** What the session said, on one line. */
  text: string;
  /**
   * Is it about the connection and not about the account or the request? Only
   * `server_error` is. A class this has not seen is not: a new session may well
   * run into the same one.
   */
  passing: boolean;
};

/** The end of the file is enough, and a long session's transcript is many MB. */
const TAIL_BYTES = 1024 * 1024;

type Entry = {
  type?: unknown;
  subtype?: unknown;
  isSidechain?: unknown;
  isApiErrorMessage?: unknown;
  error?: unknown;
  timestamp?: unknown;
  message?: { model?: unknown; content?: unknown };
};

function tailLines(path: string): string[] {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const from = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - from);
    const read = readSync(fd, buffer, 0, buffer.length, from);
    const lines = buffer.toString("utf8", 0, read).split("\n");
    // The first one is cut somewhere in its middle.
    if (from > 0) lines.shift();
    return lines.filter((l) => l.trim());
  } finally {
    closeSync(fd);
  }
}

/** Without control characters, which would reach the terminal, and not endless. */
function oneLine(text: string): string {
  const line = text
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are the point
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim();
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/**
 * The API error this transcript's session stopped on, or null: it did not, it
 * went on since, or the end of the file cannot be read for certain. A line that
 * is not JSON is one being written, or another agent's file.
 */
export function endedOnApiError(path: string): ApiError | null {
  let lines: string[];
  try {
    lines = tailLines(path);
  } catch {
    return null;
  }
  for (const line of lines.reverse()) {
    let e: Entry | null;
    try {
      e = JSON.parse(line) as Entry | null;
    } catch {
      return null;
    }
    if (typeof e !== "object" || e === null) return null;
    if (e.type === "api-request") return null;
    if (e.type === "system" && e.subtype === "api_error") return null;
    // A subagent's, which older versions kept in the same file.
    if (e.isSidechain === true) continue;
    if (e.type !== "user" && e.type !== "assistant") continue;
    if (
      e.type !== "assistant" ||
      e.isApiErrorMessage !== true ||
      e.message?.model !== "<synthetic>"
    ) {
      return null;
    }
    const at = Date.parse(String(e.timestamp));
    if (Number.isNaN(at)) return null;
    const content = Array.isArray(e.message.content) ? e.message.content : [];
    const text = content
      .map((c: { text?: unknown }) =>
        typeof c?.text === "string" ? c.text : "",
      )
      .join(" ");
    return {
      at,
      text: oneLine(text) || `an API error (${oneLine(String(e.error))})`,
      passing: e.error === "server_error",
    };
  }
  return null;
}
