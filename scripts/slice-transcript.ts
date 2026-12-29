/**
 * Did a session end its turn on an API error, did someone speak to it, and what
 * did it use (`tokensIn`)? Read from Claude Code's own transcript, the JSONL file
 * it writes per session under `~/.claude/projects/`.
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
 *
 * WHO SAID A `user` ENTRY
 * -----------------------
 * Read the same day in 250 transcripts. Most `user` entries are the results of
 * tools. `origin.kind` says who the others are from: `human`; `task-notification`,
 * a background task that ended; `peer`, another session's message, or a subagent
 * of this one, which has a `senderTaskId`. An entry without an origin is a prompt
 * from `claude -p`, or Claude Code's own: `isMeta`, `isCompactSummary`, or a text
 * in a tag of its own. What is typed while the session is at work comes as an
 * `attachment` of type `queued_command`, with the same `origin`.
 */

import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
} from "node:fs";
import { join, sep } from "node:path";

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

type Spoken = Entry & {
  isMeta?: unknown;
  isCompactSummary?: unknown;
  origin?: Origin;
  attachment?: { type?: unknown; origin?: Origin };
};
type Origin = { kind?: unknown; senderTaskId?: unknown } | null;

/** Claude Code's own texts in entries that name no origin. */
const OWN_TEXT =
  /^\s*(<(task-notification|local-command-)|\[Request interrupted)/;

/** Is this entry something a person said, in the tab or through another session? */
function isTold(e: Spoken): boolean {
  if (e.isSidechain === true || e.isCompactSummary === true) return false;
  const queued =
    e.type === "attachment" && e.attachment?.type === "queued_command";
  if (e.type !== "user" && !queued) return false;
  const origin = queued ? e.attachment?.origin : e.origin;
  if (origin) {
    return (
      origin.kind === "human" ||
      (origin.kind === "peer" && origin.senderTaskId === undefined)
    );
  }
  if (queued || e.isMeta === true) return false;
  const content = e.message?.content;
  if (typeof content === "string") return !OWN_TEXT.test(content);
  if (!Array.isArray(content)) return false;
  return (
    !content.some((c) => c?.type === "tool_result") &&
    content.some((c) => c?.type === "text" && !OWN_TEXT.test(String(c.text)))
  );
}

/**
 * Did anyone speak to this transcript's session after `since`? The whole file is
 * read, because the answer can be hours of work before its end.
 */
export function toldSince(path: string, since: number): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  return text.split("\n").some((line) => {
    if (!line.includes('"user"') && !line.includes('"queued_command"')) {
      return false;
    }
    try {
      const e = JSON.parse(line) as Spoken | null;
      return e !== null && Date.parse(String(e.timestamp)) > since && isTold(e);
    } catch {
      return false;
    }
  });
}

/**
 * How both of a land's reviews start (`standardsPrompt` and `specPrompt` in
 * slice-run.ts). It is what tells a review's transcript from the resolver's:
 * they are `claude -p` runs in the same worktree.
 */
export const REVIEW_OPENING = "You are reviewing a diff on ONE axis only";

/** `input` is what was newly read: the cache's hits are not in it. */
export type Tokens = { output: number; input: number };
/** Null for what cannot be said: no transcript, or one that cannot be read. */
export type TicketTokens = { sessions: Tokens | null; reviews: Tokens | null };

type Used = Entry & {
  entrypoint?: unknown;
  message?: {
    id?: unknown;
    model?: unknown;
    content?: unknown;
    usage?: {
      input_tokens?: number;
      cache_creation_input_tokens?: number;
      output_tokens?: number;
    };
  };
};

/**
 * Every entry of a transcript, to `each`. False when one cannot be read. A last
 * line without its newline is one being written, and is left out: a session often
 * still sits at its prompt when its slice lands.
 */
function eachEntry(path: string, each: (e: Used) => void): boolean {
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const e = JSON.parse(line) as Used | null;
      if (typeof e === "object" && e !== null) each(e);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * What the sessions of one worktree used, and the reviews of it, from `dir`,
 * where Claude Code keeps the transcripts of everything started there.
 *
 * Read on 2026-12-29 in 821 transcripts of slice worktrees. One answer of the model
 * is several lines, one per block, each with the same `message.id` and the usage
 * of the whole answer, so an id counts once. A resumed session repeats lines of
 * the one before in a file of its own, so it counts once over all of them. A
 * subagent has a file under `<session>/subagents/`, and is part of what the
 * session used. `entrypoint` is `cli` for a session and `sdk-cli` for `claude -p`.
 *
 * The resolver is in neither number: it is a cost of the conflict, not of the
 * ticket's level.
 */
export function tokensIn(dir: string | null): TicketTokens {
  type Kind = "sessions" | "reviews";
  const answers = {
    sessions: new Map<string, Tokens>(),
    reviews: new Map<string, Tokens>(),
  };
  const unreadable = new Set<Kind>();
  let names: string[] = [];
  try {
    names = dir
      ? readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) =>
          f.endsWith(".jsonl"),
        )
      : [];
  } catch {
    // No directory: no transcript of either.
  }
  for (const name of names.filter((f) => !f.includes(sep))) {
    const own = new Map<string, Tokens>();
    let headless = false;
    let opening: string | null = null;
    const count = (e: Used) => {
      if (e.entrypoint === "sdk-cli") headless = true;
      if (opening === null && e.type === "user") {
        const said = e.message?.content;
        opening = Array.isArray(said)
          ? said.map((c) => String(c?.text ?? "")).join("")
          : String(said ?? "");
      }
      const { id, model, usage } = e.message ?? {};
      if (e.type !== "assistant" || model === "<synthetic>" || !usage) return;
      own.set(String(id), {
        output: usage.output_tokens ?? 0,
        input:
          (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      });
    };
    const under = join(name.slice(0, -".jsonl".length), "subagents") + sep;
    let readable = eachEntry(join(dir as string, name), count);
    for (const sub of names.filter((f) => f.startsWith(under))) {
      if (!eachEntry(join(dir as string, sub), count)) readable = false;
    }
    const isReview = (opening ?? "").startsWith(REVIEW_OPENING);
    if (!readable) {
      // Whose it is may be in the part that could not be read.
      if (opening === null || isReview) unreadable.add("reviews");
      if (opening === null || !(isReview || headless)) {
        unreadable.add("sessions");
      }
      continue;
    }
    if (headless && !isReview) continue;
    const into = answers[isReview ? "reviews" : "sessions"];
    for (const [id, used] of own) into.set(id, used);
  }
  const sum = (kind: Kind): Tokens | null => {
    const all = [...answers[kind].values()];
    if (unreadable.has(kind) || all.length === 0) return null;
    return all.reduce((a, b) => ({
      output: a.output + b.output,
      input: a.input + b.input,
    }));
  };
  return { sessions: sum("sessions"), reviews: sum("reviews") };
}
