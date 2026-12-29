/**
 * The issue tracker, as a CONTRACT rather than a set of `gh` calls.
 *
 *   tracker.listReady(label)   # ids of the open tickets carrying `label`
 *   tracker.get(id)            # title, state, labels, url
 *   tracker.blockers(id)       # every ticket blocking `id`, each with its state
 *   tracker.body(id)           # the ticket text — the spec a slice is built to
 *   tracker.close(id, comment) # the step that unblocks the next wave (see below)
 *
 * and six optional ones: `children(id)` and `parentClaims()` for hierarchy,
 * `addBlocker(id, blockerId)` for `--sync-edges`, `thread(id)` for a ticket with
 * its comments, `idAfter(before, id)` and `blocking(id)` for a project in several
 * repos.
 *
 * `slice.config.ts` names one under `tracker`; `github()` below is the adapter
 * that ships. Nothing here reads the config, on purpose — the config imports
 * this file's constructor, and a module that imported the config back would
 * be a cycle. Same shape as scripts/slice-gates.ts.
 *
 * WHY A CONTRACT AND NOT A CONFIG STRING
 * --------------------------------------
 * Three things about the graph are load-bearing, and none of them fits in a
 * string:
 *
 *  1. THE PLAN IS BUILT FROM ONE DIRECTION. What may start, and in which wave,
 *     comes from `blockers(id)` alone: the dispatcher derives every reverse edge
 *     by inverting the forward ones over the set it holds (assignWaves /
 *     printTree in slice-run.ts), and an adapter must not need the other
 *     direction. The optional `blocking(id)` is that direction, for the one
 *     thing inverting cannot find: a ticket in ANOTHER project that waits for
 *     one of this run's. It changes the order of a run and nothing else. GitHub
 *     answers it under `dependencies/blocking`; `dependencies/blocks` is a 404,
 *     which this file used to read as "cannot be asked". Linear and Jira model
 *     the relation as a symmetric link with a type; an adapter for them answers
 *     both from that link and ignores the rest.
 *
 *  2. CLOSING IS LOAD-BEARING, NOT COSMETIC. A blocker counts as cleared iff
 *     its state is `closed` — that is the whole scheduling rule, and `close`
 *     is what makes it true. On GitHub the dependency is cleared only when the
 *     blocking issue is closed, so `gh issue close` is what lets the next wave
 *     start. THE CONTRACT: `close(id)` must leave the ticket in whatever state
 *     `blockers()` reports as `closed`. A tracker whose "done" is not its
 *     "closed" — a Linear workflow with a Done column that keeps its relations,
 *     say — must map `close` onto the state its `blockers` reads as cleared,
 *     or the loop deadlocks silently: every downstream ticket stays blocked,
 *     and nothing anywhere says why.
 *
 *  3. TWO CONSUMERS READ THE GRAPH DIFFERENTLY. slice-run.ts needs the full
 *     blocker list WITH states, to split a ticket's blockers into "in this
 *     run's set" and "outside it" (the second kind is reported, never
 *     scheduled around). slice-session.sh needs only the count of open ones,
 *     as a refuse-to-launch check. So `blockers` returns everything with
 *     states and `openBlockers` below is the one filter both halves use; the
 *     shell reaches it through the bridge in scripts/slice-config.ts rather
 *     than re-implementing the graph in bash.
 *
 * TICKET IDS ARE STRINGS, AND THE TRACKER SAYS WHAT THEY LOOK LIKE
 * ---------------------------------------------------------------
 * GitHub's are digits; Linear's are `ENG-123`. An id has to survive branch
 * naming (`ticket/{n}`), argv parsing in the dispatcher and the shell scripts,
 * the round trip back out of a branch name, and the autostart marker — so
 * every one of those reads `idPattern` from the tracker instead of assuming
 * `[0-9]+`. The pattern is tested by bash's `=~` as well as by JavaScript,
 * which is why it must be written in the subset both understand: see
 * `idPatternProblem` for the rules.
 *
 * A BLOCKER IN ANOTHER PROJECT HAS AN ID OF ITS OWN
 * -------------------------------------------------
 * GitHub's dependencies cross repos: a frontend issue can be blocked by a
 * backend one. `blockers` names such a ticket by an id `idPattern` does not
 * match, `owner/repo#140` from `github()`. So it is never in a run's set,
 * never a branch and never closed here. The dispatcher only waits for it,
 * re-reading it through `get` every round until the other project's own land
 * closes it. Read as a bare `140`, it was THIS repo's #140: another ticket,
 * with a state of its own. `addBlocker` takes the same id for `--sync-edges`,
 * and writes the edge on this repo's ticket. A tracker with no other projects
 * never returns one, and nothing changes for it.
 */

import { spawnSync } from "node:child_process";
import { NET_RETRY_SECONDS, isNetworkError } from "./slice-net";

export type TicketId = string;

/**
 * Two states, on purpose. A tracker may have twelve; the loop cares about one
 * question — does this ticket still block its dependents — and `closed` is
 * the answer "no". Map everything else to `open`.
 */
export type TicketState = "open" | "closed";

export type TicketInfo = {
  id: TicketId;
  title: string;
  state: TicketState;
  labels: string[];
  url: string;
};

/** `id` may name a ticket in another project; see the header. */
export type Blocker = { id: TicketId; state: TicketState };

/** A ticket as someone would read it on the tracker, comments included. */
export type TicketThread = {
  title: string;
  url: string;
  body: string;
  comments: { author: string; at: string; body: string }[];
};

export type Tracker = {
  /** Shown in the dispatcher's banner and in error messages. */
  name: string;
  /**
   * What a ticket id looks like, as a regex SOURCE valid in both JavaScript
   * and POSIX ERE (bash `=~`), anchored with `^` and `$`. `^[0-9]+$` for
   * GitHub. See `idPatternProblem`.
   */
  idPattern: string;
  /** How a ticket is written for humans; `{n}` is the id. `#{n}` for GitHub. */
  refTemplate: string;
  /**
   * The id `#<id>` stands for in a text, when `before` is what is in front of
   * it on its line. Optional: without it, `#<id>` is always this project's own.
   *
   * It is for a project in several repos, whose tickets say "Backend #281" and
   * mean the other repo's. The adapter knows the names, so it answers with the
   * id `blockers` gives such a ticket, or with `id` unchanged when `before`
   * names nothing it knows. Every reader of a ticket's text asks it (`idsIn`).
   */
  idAfter?(before: string, id: TicketId): TicketId;
  /** Ids of every OPEN ticket carrying `label`. */
  listReady(label: string): TicketId[];
  /**
   * Throws if the ticket cannot be read — an unreadable ticket is not an open
   * one. Reads every id `blockers` returns, another project's included, and
   * answers with the id it was asked for.
   */
  get(id: TicketId): TicketInfo;
  /**
   * Every ticket blocking `id`, closed ones included, each with its state. A
   * blocker in another project comes back under an id outside `idPattern`
   * (see the header).
   */
  blockers(id: TicketId): Blocker[];
  /**
   * The other direction: every ticket `id` blocks, each with its state, under
   * the ids `blockers` would give them, so one in another project comes back
   * under an id outside `idPattern`. Optional. The dispatcher asks it once per
   * ticket of a run and starts one that an open ticket in another project waits
   * for before the others; without it a run keeps the order it was given. Throws
   * when it cannot be read, and that ticket then keeps its place.
   */
  blocking?(id: TicketId): { id: TicketId; state: TicketState }[];
  /**
   * The ticket text; empty string when it has none. Reads another project's
   * ticket too, under the id `blockers` gives it: a `## Parent` can name one.
   */
  body(id: TicketId): string;
  /**
   * The ticket with its comments, for what a session may need to read and
   * cannot fetch: `refsBrief` asks it for this ticket and for every ticket its
   * body names, another project's included. Optional; a tracker without it
   * gives a session no `.slice-refs.md`. Throws if the ticket cannot be read.
   */
  thread?(id: TicketId): TicketThread;
  /**
   * The tickets hanging UNDER this one, if the tracker models hierarchy
   * natively; `[]` when it has none. Optional — most trackers do not model it
   * at all, and an adapter that omits this stays valid: the dispatcher falls
   * back to the `## Parent` convention through `parentFromBody`.
   *
   * Children and not parent, because this is the direction GitHub can
   * actually answer. `/issues/{n}/sub_issues` lists children; nothing returns a
   * parent, and deriving one would mean scanning every candidate. A tracker
   * that natively knows the parent instead — Jira's epic link, Linear's parent
   * — answers this by querying its children, which both support.
   *
   * A parent is not a blocker and must never be reported as one. A blocker says
   * "do that first"; a parent says "this is not work, it is a heading over
   * work". They schedule differently: a blocker delays a slice by a wave, a
   * parent means there is no slice here at all.
   */
  children?(id: TicketId): TicketId[];
  /**
   * Every ticket, OPEN OR CLOSED, whose body has a `## Parent` section.
   * Optional; the prose counterpart of `children`, for the hierarchy that
   * exists only as a heading someone typed.
   *
   * It exists because a parent's children leave the ready set as they land.
   * Read from the set alone, a spec whose tickets are all closed looks like an
   * ordinary ticket with nothing under it, and gets a session of its own. One
   * call per plan, not one per ticket. An adapter may return more than asked
   * for: the caller runs `parentFromBody` over every body itself.
   */
  parentClaims?(): { id: TicketId; state: TicketState; body: string }[];
  /**
   * Record that `id` is blocked by `blockerId`. Optional, and NOTHING calls it
   * unless the human asked for it in so many words (`--sync-edges`): every
   * other write azelf makes to a tracker is a close-on-land, which is a fact
   * about work that already happened. This one asserts a relationship, and a
   * wrong assertion here reshapes the plan.
   *
   * Must be idempotent-ish: an edge that already exists is the outcome asked
   * for, so re-recording it succeeds rather than throwing. Throws only when the
   * edge could not be made.
   *
   * `blockerId` may be a ticket in another project, under the id `blockers`
   * gives it. `id` is always this project's.
   */
  addBlocker?(id: TicketId, blockerId: TicketId): void;
  /** Put the ticket in the state `blockers` reports as `closed`. Throws on failure. */
  close(id: TicketId, comment: string): void;
};

/** What it takes to read ticket ids out of a text. Every `Tracker` is one. */
export type IdReader = Pick<Tracker, "idPattern" | "idAfter">;

// ─── shared by both consumers ─────────────────────────────────────────────

/** The blockers that still block. The ONE definition of "still", used by both halves. */
export const openBlockers = (blockers: Blocker[]): Blocker[] =>
  blockers.filter((b) => b.state !== "closed");

/**
 * Sort order for ids: numeric where they are numbers, so `#9` sorts before
 * `#12`, and the same numeric-aware collation for `ENG-9` before `ENG-12`.
 * Replaces `a.number - b.number`, which needed the ids to BE numbers.
 */
export const compareIds = (a: TicketId, b: TicketId): number =>
  a.localeCompare(b, "en", { numeric: true });

/** `{n}` → the id. `.split().join()` rather than `replaceAll`, which needs a newer lib target. */
export const refFor = (tpl: string, id: TicketId): string =>
  tpl.split("{n}").join(id);

/**
 * Why an `idPattern` is unusable, or `null` if it is fine.
 *
 * The same string is compiled by JavaScript AND handed to bash's `=~`, which
 * on macOS is the system regcomp — POSIX ERE, with no `\d`, no `\w`, no `\b`
 * and no `(?:…)`. A pattern that uses any of those works in the dispatcher
 * and silently rejects every ticket in the shell, which is exactly the kind of
 * half-widened failure this phase exists to prevent.
 */
export function idPatternProblem(source: string): string | null {
  if (!source.startsWith("^") || !source.endsWith("$")) {
    return "must be anchored with ^ and $ — it is tested against a whole argument";
  }
  if (/\\[dDwWsSbB]/.test(source)) {
    return "must be POSIX ERE as well as JavaScript: no \\d, \\w, \\s or \\b (bash's =~ on macOS has none of them) — spell the class out, e.g. [0-9]";
  }
  if (source.includes("(?")) {
    return "must be POSIX ERE as well as JavaScript: no (?…) groups";
  }
  try {
    new RegExp(source);
  } catch (e) {
    return `does not compile: ${e instanceof Error ? e.message : String(e)}`;
  }
  return null;
}

const escapeRegExp = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The inverse of `ticket/{n}` + id: read the id back out of a branch name, or
 * `null` if the branch is not a slice branch. The id is matched by
 * `idPattern` with its anchors folded into the branch's own, so what comes
 * back is a whole id and not a prefix of one.
 */
export function idFromBranch(
  branchPattern: string,
  idPattern: string,
  branch: string,
): TicketId | null {
  const [pre = "", suf = ""] = branchPattern.split("{n}");
  const inner = idPattern.slice(1, -1);
  const m = branch.match(
    new RegExp(`^${escapeRegExp(pre)}(${inner})${escapeRegExp(suf)}$`),
  );
  return m?.[1] ?? null;
}

/**
 * The lines under a `## <name>` heading, up to the next heading of the same
 * level or deeper. Shared by the two body readers below.
 *
 * Section-scoped on purpose, and that scope is the whole point: a bare `#17`
 * somewhere in a paragraph is a MENTION, not a hierarchy. Ticket bodies
 * cross-reference each other constantly — "reads best after #19", "supersedes
 * #4" — and a parser that read those as structure would exclude tickets that
 * are merely being polite about context. Only what sits under the heading
 * counts.
 */
function section(body: string, name: string): string {
  const lines = body.split("\n");
  const start = lines.findIndex((l) =>
    new RegExp(`^#{1,6}\\s+${name}\\s*$`, "i").test(l.trim()),
  );
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,6}\s/.test(l.trim()));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

/**
 * Every id matching the tracker's `idPattern` in `text`, in order, without
 * duplicates.
 *
 * `owner/repo#140` is a ticket in another repo, and is read whole, in lower
 * case, the way `github().blockers` names it. Read as `#140`, it was this
 * repo's #140, and a body naming the other repo's ticket claimed this one.
 * "Backend #140" is the same mistake in words, and only the tracker knows what
 * "Backend" is: any other `#140` goes through its `idAfter`.
 */
function idsIn(text: string, ids: IdReader): TicketId[] {
  // The tracker's refTemplate is `#{n}` on GitHub, so the marker is the `#`.
  // Anchors are stripped: this searches within a line rather than matching one.
  const inner = ids.idPattern.slice(1, -1);
  const found = text.matchAll(
    new RegExp(`(?:\\b([\\w.-]+/[\\w.-]+))?#(${inner})\\b`, "g"),
  );
  return [
    ...new Set(
      [...found].map((m) => {
        const [, repo, id = ""] = m;
        if (repo) return `${repo.toLowerCase()}#${id}`;
        const line = text.lastIndexOf("\n", m.index) + 1;
        return ids.idAfter?.(text.slice(line, m.index), id) ?? id;
      }),
    ),
  ];
}

/** A ticket's comments, one section each, oldest first as the tracker gives them. */
const commentSections = (t: TicketThread): string[] =>
  t.comments.map((c) => `### ${c.author}, ${c.at}\n\n${c.body.trim()}`);

/**
 * The ticket as a session and a review read it: its body, then its comments.
 *
 * A comment is part of the ticket. On consumer-b's Backend #196 the working
 * assumptions and a lock on one file stood only in the ticket's own comment, and
 * its body did not point there; a session cannot fetch the issue, and the spec
 * review was never shown it. Comments that cannot be read cost a line and not
 * the brief, since the body is what the ticket mostly is.
 *
 * Throws when the body cannot be read, as `Tracker.body` does.
 */
export function ticketText(tracker: Tracker, id: TicketId): string {
  if (!tracker.thread) return tracker.body(id) || "(no body)";
  let thread: TicketThread;
  try {
    thread = tracker.thread(id);
  } catch (e) {
    return `${
      tracker.body(id) || "(no body)"
    }\n\n(this ticket's comments could not be read: ${errorLine(e)})`;
  }
  const body = thread.body || "(no body)";
  if (!thread.comments.length) return body;
  return [
    body,
    "## Comments on this ticket",
    "Oldest first. They are part of the ticket, and a later one can correct what is above it.",
    ...commentSections(thread),
  ].join("\n\n");
}

/**
 * What goes in `.slice-ticket.md`, and what a `startCheck` reads before there is
 * one: the title and the link, then `ticketText`. It ends in exactly one newline,
 * whatever the body has, as the prep's `printf '%s\n' "$(…)"` writes it: a check
 * that reads line by line must not lose the last line. Throws when the tracker
 * cannot be read.
 */
export function ticketBrief(tracker: Tracker, id: TicketId): string {
  const t = tracker.get(id);
  const text = ticketText(tracker, id).replace(/\n+$/, "");
  return `# ${refFor(tracker.refTemplate, id)} — ${t.title}\n\n${
    t.url
  }\n\n---\n\n${text}\n`;
}

/** At most this many tickets in one `.slice-refs.md`, and this many bytes. */
const REFS_MAX_TICKETS = 30;
const REFS_MAX_BYTES = 256 * 1024;

/**
 * What goes in `.slice-refs.md`: every OTHER ticket this one names, in its body
 * or its comments, each with its comments. Empty when it names none, which is no
 * file. Its parent is left out, since `.slice-parent.md` has that one, and its
 * own comments are in `.slice-ticket.md` (`ticketText`), because a file that
 * says "a requirement only these state is not yours" is no place for them.
 *
 * On consumer-b's Backend #180 a ticket put deciding facts in a comment on
 * another issue, and a session cannot fetch issues. Over-fetching costs a few
 * calls and no context, because the file is read only when the ticket points
 * at it. A name that cannot be read gets a line saying so, and nothing stops: a
 * `#3` in prose may be no ticket at all.
 */
export function refsBrief(tracker: Tracker, id: TicketId): string {
  if (!tracker.thread) return "";
  const thread = tracker.thread.bind(tracker);
  const ref = (t: TicketId) =>
    t.includes("/") ? t : refFor(tracker.refTemplate, t);

  let named: TicketId[];
  try {
    const own = thread(id);
    const parent = parentFromBody(own.body, tracker);
    // In the `try` too: a repo's name can cost the tracker a call (`idAfter`).
    named = idsIn(
      [own.body, ...own.comments.map((c) => c.body)].join("\n"),
      tracker,
    ).filter((t) => t !== id && t !== parent);
  } catch (e) {
    return `# What ${ref(id)} names\n\n(${ref(
      id,
    )} could not be read, so neither could what it names: ${errorLine(e)})`;
  }
  const reading = named.slice(0, REFS_MAX_TICKETS);

  const sections: string[] = [];
  let size = 0;
  const unread: TicketId[] = named.slice(REFS_MAX_TICKETS);
  for (const [i, t] of reading.entries()) {
    if (size >= REFS_MAX_BYTES) {
      unread.unshift(...reading.slice(i));
      break;
    }
    let section: string;
    try {
      const th = thread(t);
      section = [
        `## ${ref(t)} — ${th.title}`,
        ...(th.url ? [th.url] : []),
        th.body.trim() || "(no body)",
        ...commentSections(th),
      ].join("\n\n");
    } catch (e) {
      section = `## ${ref(t)}\n\n(could not be read: ${errorLine(e)})`;
    }
    size += Buffer.byteLength(section);
    sections.push(section);
  }
  if (!sections.length) return "";

  const text = sections.join("\n\n");
  const bytes = Buffer.from(text);
  const kept =
    bytes.length > REFS_MAX_BYTES
      ? `${bytes.subarray(0, REFS_MAX_BYTES).toString()}\n\n(cut at ${
          REFS_MAX_BYTES / 1024
        } KB)`
      : text;
  return [
    `# What ${ref(id)} names`,
    "Written when this session started. A requirement only these state is not this ticket's.",
    kept,
    ...(unread.length
      ? [`(not read, over the limit: ${unread.map(ref).join(", ")})`]
      : []),
  ].join("\n\n");
}

/**
 * The line of an error worth printing. The GitHub adapter's message is
 * `gh … failed:` with all of `gh`'s stderr below it, and the line after that
 * header is the one that says what happened.
 */
export function errorLine(e: unknown): string {
  const lines = (e instanceof Error ? e.message : String(e))
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const at = lines.length > 1 && lines[0]?.endsWith("failed:") ? 1 : 0;
  return lines[at] ?? "no message";
}

/**
 * The ticket this one names as its parent, or `null`.
 *
 * Reads the `## Parent` convention that ticket-writing skills emit. This is a
 * FALLBACK: a tracker that models hierarchy natively should answer through
 * `Tracker.parent`, and the dispatcher prefers that. It exists because the
 * convention is real and the native edge frequently is not — a body can assert
 * a parent that GitHub has no record of, which is exactly the case that made
 * five overlapping slices look like five independent ones.
 */
export function parentFromBody(body: string, ids: IdReader): TicketId | null {
  return idsIn(section(body, "parent"), ids)[0] ?? null;
}

/**
 * The ticket ids a body says it is blocked by.
 *
 * Two places are read, and neither is "every id in the body":
 *
 *  1. The `## Blocked by` section — unless it opens with "None". Then it is
 *     empty, whatever it goes on to mention: "None. #62 and #63 have landed."
 *     names two tickets and no blocker. A section with list items is read
 *     through its items alone: "- #99 — the storage policy" is a claim, and
 *     the prose under the list ("#97 and #98 landed already") is not. A section
 *     without one is read whole. The marker must be followed by a space, so an
 *     italic note (`*#99 is close, ask first*`) is prose, not an item.
 *  2. The rest of any sentence that says "blocked on" or "blocked by", up to
 *     the next `.`, `;` or line end. Ticket writers put the strongest form of
 *     the claim outside the section: "**Blocked on #2 (the egress trigger) and
 *     #3 (the authorizer).** Do not start early." A negated phrase ("not
 *     blocked by #19", "isn't blocked on", "no longer blocked by") is skipped.
 *
 * `section()` explains why a bare `#17` in a paragraph is a mention and not
 * structure. That still holds: "reads best after #19" is not read. This reads
 * one phrase whose only meaning is the claim.
 *
 * `[]` covers both "nothing is said" and "the section says None", which are
 * the same fact for scheduling. Note what this does NOT do: it reports what
 * the body CLAIMS, which may disagree with the tracker's own edges. Reconciling
 * the two is the caller's business, and azelf never writes the difference
 * unless asked in so many words.
 */
export function blockersFromBody(body: string, ids: IdReader): TicketId[] {
  return [...new Set(blockerClaims(body, ids).map((c) => c.id))];
}

/**
 * The line of `body` that `blockersFromBody` took `id` from, trimmed, or
 * `null` when it does not take it. A refusal quotes it, so whoever reads the
 * refusal can see whether the body meant it — "#99" alone does not say.
 */
export function blockerLine(
  body: string,
  id: TicketId,
  ids: IdReader,
): string | null {
  return blockerClaims(body, ids).find((c) => c.id === id)?.line ?? null;
}

/** Each id `blockersFromBody` reads, with the line it is read from, in order. */
function blockerClaims(
  body: string,
  ids: IdReader,
): { id: TicketId; line: string }[] {
  const claims: { id: TicketId; line: string }[] = [];
  const lines = section(body, "blocked by")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  // Leading list and emphasis markers are decoration: "- None", "**None.**".
  if (!/^[-*_>\s]*none\b/i.test(lines[0] ?? "")) {
    const items = lines.filter((l) => /^(?:[-*+]|\d+[.)])\s/.test(l));
    for (const line of items.length > 0 ? items : lines) {
      for (const id of idsIn(line, ids)) claims.push({ id, line });
    }
  }

  for (const m of body.matchAll(/\bblocked\s+(?:on|by)\b([^.;\n]*)/gi)) {
    const before = body.slice(Math.max(0, m.index - 12), m.index);
    if (/(?:\bnot|n't|\bno longer)\s+$/i.test(before)) continue;
    const start = body.lastIndexOf("\n", m.index) + 1;
    const end = body.indexOf("\n", m.index);
    const line = body.slice(start, end < 0 ? undefined : end).trim();
    for (const id of idsIn(m[1] ?? "", ids)) claims.push({ id, line });
  }
  return claims;
}

/**
 * The OPEN blockers a ticket's BODY claims that the tracker has no edge for.
 *
 * This is a DISAGREEMENT, not a defect, and the two sides fail differently: a
 * body is written once by whoever sliced the work and is never updated, while
 * the tracker's edges are what the dispatcher actually schedules on. So the
 * body is a claim about intent and the edge is the operative fact, and where
 * they differ the honest move is to say so and let a human decide — which is
 * why this returns a list rather than writing anything.
 *
 * `known` is the tracker's FULL blocker list, closed ones included. A claimed
 * edge whose blocker is already closed is not missing: the tracker recorded it
 * and then cleared it by closing, which is the normal end of an edge's life.
 * Passing only the open blockers here would re-report every edge the plan has
 * already worked through, and `--sync-edges` would then rewrite them.
 *
 * `self` drops a ticket that names itself, which is a typo rather than a cycle
 * — `addBlocker` would be rejected by any tracker, but reporting it as a
 * missing edge invites someone to try.
 *
 * `stateOf` drops a claimed blocker that is closed, edge or no edge: it blocks
 * nothing, and a body is never edited to say so. It answers `undefined` for a
 * ticket the tracker cannot read, and that one STAYS in the list — a typo in a
 * body should be seen, not swallowed. Without `stateOf` nothing is dropped.
 */
export function bodyOnlyBlockers(
  body: string,
  known: Blocker[],
  ids: IdReader,
  self?: TicketId,
  stateOf?: (id: TicketId) => TicketState | undefined,
): TicketId[] {
  const have = new Set(known.map((b) => b.id));
  return blockersFromBody(body, ids).filter(
    (id) => id !== self && !have.has(id) && stateOf?.(id) !== "closed",
  );
}

/**
 * A ticket that other tickets hang under. `openChildren` is the subset still
 * open: empty means the epic is finished and only its label is left over.
 */
export type Epic = {
  id: TicketId;
  children: TicketId[];
  openChildren: TicketId[];
};

/**
 * The tickets in `ids` that other tickets hang under, wherever those are.
 *
 * Three sources, and the cheap one is not the trusted one. The `## Parent`
 * convention is read from bodies the dispatcher fetches anyway; a tracker that
 * models hierarchy natively answers `children()` and OVERRIDES the prose,
 * because structured data beats a heading someone typed. The prose path cannot
 * simply be dropped in its favour, though: the case this was written for had
 * four tickets naming `#17` as their parent while GitHub's sub-issue graph was
 * empty, so the native answer alone would have found nothing at all.
 *
 * Only parents INSIDE the set count. A parent outside it is context, not a
 * scheduling fact — it is not competing for a worktree, and excluding on it
 * would drop a runnable ticket because of a heading somewhere else entirely.
 *
 * CHILDREN count wherever they are, and in whatever state. They used to count
 * only inside the set, and that had a hole exactly where it mattered: children
 * leave the ready set as they land, so a spec whose tickets were all done
 * stopped being an epic and became a wave-1 ticket — a session opened on the
 * whole spec. `children()` already returns closed children; `parentClaims()`
 * is how the prose ones outside the set are found. A tracker with neither
 * still sees the children in the set, as before.
 *
 * `state` answers for a child whose state nothing here has seen yet (a native
 * child outside the set). Without it, or when it throws, the child counts as
 * open: "this epic still has work under it" is the reading that is cheap to be
 * wrong about.
 *
 * Pure and injectable rather than reaching for the module's `tracker`, so the
 * inversion can be tested without a network or a config: `slice-run.ts` does
 * its work at import time and cannot host a testable function.
 */
export function findEpics(
  ids: TicketId[],
  from: IdReader &
    Pick<Tracker, "body"> &
    Partial<Pick<Tracker, "children" | "parentClaims">> & {
      state?: (id: TicketId) => TicketState;
    },
): Epic[] {
  const inSet = new Set(ids);
  const parentOf = new Map<TicketId, TicketId>();
  const seenState = new Map<TicketId, TicketState>();

  for (const id of ids) {
    const named = parentFromBody(from.body(id), from);
    if (named && inSet.has(named) && named !== id) parentOf.set(id, named);
  }
  if (from.parentClaims) {
    for (const claim of from.parentClaims()) {
      seenState.set(claim.id, claim.state);
      const named = parentFromBody(claim.body, from);
      if (named && inSet.has(named) && named !== claim.id) {
        parentOf.set(claim.id, named);
      }
    }
  }
  // Applied last so the tracker's own answer wins where it has one.
  if (from.children) {
    for (const id of ids) {
      for (const kid of from.children(id)) {
        if (kid !== id) parentOf.set(kid, id);
      }
    }
  }

  const isOpen = (id: TicketId): boolean => {
    const seen = seenState.get(id);
    if (seen) return seen === "open";
    if (!from.state) return true;
    try {
      return from.state(id) === "open";
    } catch {
      return true;
    }
  };

  const byParent = new Map<TicketId, TicketId[]>();
  for (const [child, parent] of parentOf) {
    byParent.set(parent, [...(byParent.get(parent) ?? []), child]);
  }
  return [...byParent.entries()]
    .map(([id, kids]) => {
      const children = kids.sort(compareIds);
      return { id, children, openChildren: children.filter(isOpen) };
    })
    .sort((a, b) => compareIds(a.id, b.id));
}

// ─── the GitHub adapter ───────────────────────────────────────────────────

/**
 * Runs `gh` with these arguments. stdout and stderr are kept APART, unlike the
 * gates' exec: the adapter parses stdout as JSON, and a `gh` update notice on
 * stderr must not be able to break that.
 */
export type GhRunner = (args: string[]) => {
  ok: boolean;
  stdout: string;
  stderr: string;
};

export type GithubOptions = {
  /** Scripted in tests; the real binary otherwise. */
  gh?: GhRunner;
  /** How a retry waits (see `patient`). Scripted in tests; a blocking sleep otherwise. */
  sleep?: (ms: number) => void;
  /**
   * Where `gh` runs — it resolves `{owner}/{repo}` from the git remote there.
   * Any checkout of the repo will do, the slice worktrees included; defaults
   * to the current directory, which every caller has already set.
   */
  cwd?: string;
  /**
   * What your tickets call the repos of a project that has several, each name
   * with its `owner/repo`:
   *
   *   github({ repos: { backend: "acme/api", frontend: "acme/app" } })
   *
   * "Backend #281" in a ticket is then `acme/api#281`, in a `## Blocked by` and
   * a `## Parent` as much as in prose. Upper and lower case are the same, and
   * so are `Backend #281` and `backend#281`, but the name must stand directly
   * before the number and be a whole word: "mybackend #5" and "my-backend #5"
   * name nothing. A plain `#281` stays this repo's own, and so does one behind
   * a name for this very repo, so every repo of the project can use one list.
   *
   * Left out, "Backend #281" is read as this repo's #281.
   */
  repos?: Record<string, string>;
};

/**
 * The tracker could not be reached: the network, not the ticket. Named so a
 * caller can wait it out where any other failure is a bug, which it asks through
 * `isTrackerUnavailable`, and a tracker of your own may throw it too. Its message
 * has the shape every adapter failure has, a header and `gh`'s own output below.
 */
export class TrackerUnavailable extends Error {
  override name = "TrackerUnavailable";
}

/**
 * By name rather than `instanceof`: the config imports the adapter through the
 * package, the dispatcher imports this file directly, and those can be two
 * copies of the module.
 */
export const isTrackerUnavailable = (e: unknown): boolean =>
  e instanceof Error && e.name === "TrackerUnavailable";

const syncSleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** How long a run of failed retries leaves later calls at one attempt each. */
const BREAKER_MS = 60_000;

/**
 * A runner that tries again when the failure is the network, and only then.
 *
 * In the transport, so every call has it. Reposting is safe: `addBlocker` reads
 * "already been taken" as success, `close` is idempotent, and a close comment
 * doubled after a lost response is an accepted cost.
 *
 * A breaker, because a run reads every ticket every round: with the network gone
 * for good, thirty seconds per ticket would hold up the round for as long as
 * the plan is wide. After one call has used up its retries, the rest get one
 * attempt each for a minute. The first success closes it.
 */
export function patient(
  gh: GhRunner,
  opts: { sleep?: (ms: number) => void; now?: () => number } = {},
): GhRunner {
  const sleep = opts.sleep ?? syncSleep;
  const now = opts.now ?? Date.now;
  let openUntil = 0;
  const failedOnNetwork = (r: ReturnType<GhRunner>) =>
    !r.ok && isNetworkError(`${r.stderr}\n${r.stdout}`);
  return (args) => {
    let r = gh(args);
    if (!failedOnNetwork(r)) {
      if (r.ok) openUntil = 0;
      return r;
    }
    if (now() < openUntil) return r;
    for (const seconds of NET_RETRY_SECONDS) {
      sleep(seconds * 1000);
      r = gh(args);
      if (!failedOnNetwork(r)) {
        if (r.ok) openUntil = 0;
        return r;
      }
    }
    openUntil = now() + BREAKER_MS;
    return r;
  };
}

function realGh(cwd?: string): GhRunner {
  return (args) => {
    const proc = spawnSync("gh", args, {
      cwd,
      encoding: "utf8",
      // A 100-ticket listing is small, but the default 1MB truncates silently
      // and the failure would then look like malformed JSON, not a limit.
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      ok: proc.status === 0,
      stdout: proc.stdout ?? "",
      // A missing binary surfaces as proc.error with nothing on stderr; say so.
      stderr: `${proc.stderr ?? ""}${proc.error ? proc.error.message : ""}`,
    };
  };
}

/**
 * `repos` as a lookup: the `owner/repo` that a line ending just before a `#`
 * names, in lower case like every other repo here, or nothing. Throws on an
 * entry that could only ever be read wrong, when the config is loaded.
 */
function repoNames(
  repos: Record<string, string>,
): (before: string) => string | undefined {
  const byName = new Map<string, string>();
  for (const [name, repo] of Object.entries(repos)) {
    if (!name || name !== name.trim()) {
      throw new Error(
        `github: repos has the name "${name}": a name must not be empty, or start or end with a space`,
      );
    }
    if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      throw new Error(
        `github: repos["${name}"] must be "owner/repo", not ${JSON.stringify(
          repo,
        )}`,
      );
    }
    byName.set(name.toLowerCase(), repo.toLowerCase());
  }
  if (byName.size === 0) return () => undefined;
  // A whole word: no letter, digit, `.` or `-` in front. An underscore counts
  // as one only after a letter, since `_Backend #5 is done_` is emphasis. The
  // range is the accented Latin letters, which JavaScript's \w leaves out.
  const names = new RegExp(
    `(?<!(?:[^\\W_]|[\\u00C0-\\u024F])_*|[.-])(${[...byName.keys()]
      .map(escapeRegExp)
      .join("|")})\\s*$`,
    "i",
  );
  return (before) => byName.get(before.match(names)?.[1]?.toLowerCase() ?? "");
}

/** GitHub says OPEN/CLOSED from `gh issue view` and open/closed from the REST API. */
const stateOf = (raw: string): TicketState =>
  raw.toLowerCase() === "closed" ? "closed" : "open";

/**
 * The ready list's query. `$endCursor` and `pageInfo` are what
 * `gh api --paginate` needs to walk the pages; `{owner}` and `{repo}` are
 * filled in by gh from the remote, as in the REST paths below.
 */
const READY_QUERY = `query($owner: String!, $repo: String!, $label: String!, $endCursor: String) {
  repository(owner: $owner, name: $repo) {
    issues(first: 100, after: $endCursor, states: OPEN, labels: [$label], orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { number }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

/**
 * The adapter for GitHub Issues with native issue dependencies, through `gh`.
 *
 * Ids are the issue numbers, as strings. Every failure throws with `gh`'s own
 * output attached: a ticket that cannot be read is not one the loop can
 * schedule, and "0 blockers" from a failed call would be the wrong reading.
 */
export function github(opts: GithubOptions = {}): Tracker {
  const gh = patient(opts.gh ?? realGh(opts.cwd), { sleep: opts.sleep });
  const repoNamed = repoNames(opts.repos ?? {});

  /** Every failure of `gh`, as what it was: `header`, and what `gh` said below. */
  const failure = (header: string, r: ReturnType<GhRunner>): Error => {
    const said = (r.stderr || r.stdout).trim();
    const message = `${header}\n${said}`;
    return isNetworkError(said)
      ? new TrackerUnavailable(message)
      : new Error(message);
  };

  const call = <T>(args: string[]): T => {
    const r = gh(args);
    if (!r.ok) throw failure(`gh ${args.join(" ")} failed:`, r);
    try {
      return JSON.parse(r.stdout) as T;
    } catch {
      throw new Error(
        `gh ${args.join(
          " ",
        )} returned something that is not JSON:\n${r.stdout.trim()}`,
      );
    }
  };

  // This repo's `owner/repo`, in lower case, read the first time a blocker or
  // a name from `repos` needs it and then kept: one call per process, not one per ticket.
  let own: string | undefined;
  const ownRepo = (): string => {
    if (own === undefined) {
      own = call<{ nameWithOwner: string }>([
        "repo",
        "view",
        "--json",
        "nameWithOwner",
      ]).nameWithOwner.toLowerCase();
    }
    return own;
  };

  /**
   * The id of ticket `n` in `repo` (lower case; none is this repo). `blockers`,
   * `blocking` and `idAfter` all ask here, because they have to agree: a ticket
   * named two ways would be two tickets to the plan.
   */
  const idIn = (repo: string | undefined, n: TicketId): TicketId =>
    !repo || repo === ownRepo() ? n : `${repo}#${n}`;

  /**
   * One side of `id`'s dependencies, closed tickets included. The two sides
   * GitHub has are `blocked_by` and `blocking`; `blocks` is a 404.
   */
  const dependencies = (
    id: TicketId,
    side: string,
  ): { id: TicketId; state: TicketState }[] =>
    call<{ number: number; state: string; repository_url?: string }[]>([
      "api",
      `repos/{owner}/{repo}/issues/${id}/dependencies/${side}`,
      "--jq",
      "[.[] | {number, state, repository_url}]",
    ]).map((d) => {
      // `https://api.github.com/repos/<owner>/<repo>`, and `…/api/v3/repos/…`
      // on GitHub Enterprise. A ticket in another repo keeps its repo in its
      // id; see "A blocker in another project" in the header.
      const repo = d.repository_url
        ?.split("/")
        .slice(-2)
        .join("/")
        .toLowerCase();
      return { id: idIn(repo, String(d.number)), state: stateOf(d.state) };
    });

  // `owner/repo#n` is a ticket in another repo, as `idIn` writes it:
  // its repo and its number, or nothing for this repo's own id.
  const inOtherRepo = (id: TicketId): [string, string] | undefined => {
    const m = id.match(/^([^/#\s]+\/[^/#\s]+)#([0-9]+)$/);
    return m ? [m[1] as string, m[2] as string] : undefined;
  };

  return {
    name: "GitHub",
    idPattern: "^[0-9]+$",
    refTemplate: "#{n}",

    idAfter(before, id) {
      return idIn(repoNamed(before), id);
    },

    listReady(label) {
      // Not `gh issue list --label`: gh answers that through the search API,
      // which is indexed with a lag, so an issue filed seconds earlier was
      // missing and --sync-edges never read its body. The REST issues list
      // lags too. Probed on a scratch repo (gh 2.94.0, 2026-10-08) by filing
      // a labelled issue and listing straight away: this connection had it
      // 6 times out of 6 within 1.1s, the REST list had it 0 times out of 6
      // at 2s, and REST and search both took 4–12s to catch up. It also pages
      // (no cap of 100), returns no pull requests, and takes the label as a
      // variable, so a comma in it is just a comma. Newest first, as before,
      // so --max starts the same ticket.
      const args = [
        "api",
        "graphql",
        "--paginate",
        "-F",
        "owner={owner}",
        "-F",
        "repo={repo}",
        "-f",
        `label=${label}`,
        "-f",
        `query=${READY_QUERY}`,
        "--jq",
        ".data.repository.issues.nodes[].number",
      ];
      const r = gh(args);
      if (!r.ok) {
        throw failure(
          `gh api graphql (open issues labelled ${label}) failed:`,
          r,
        );
      }
      // --paginate with --jq prints one number per line, across all pages.
      const numbers = r.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      if (!numbers.every((n) => /^[0-9]+$/.test(n))) {
        throw new Error(
          `gh api graphql (open issues labelled ${label}) returned something that is not a list of issue numbers:\n${r.stdout.trim()}`,
        );
      }
      return numbers;
    },

    thread(id) {
      const other = inOtherRepo(id);
      const t = call<{
        title: string;
        url: string;
        body: string;
        comments: {
          author: { login: string } | null;
          createdAt: string;
          body: string;
        }[];
      }>([
        "issue",
        "view",
        ...(other ? [other[1], "-R", other[0]] : [id]),
        "--json",
        "title,url,body,comments",
      ]);
      return {
        title: t.title,
        url: t.url,
        body: t.body ?? "",
        comments: (t.comments ?? []).map((c) => ({
          // A deleted account has no author.
          author: c.author?.login ?? "(deleted)",
          at: c.createdAt,
          body: c.body,
        })),
      };
    },

    get(id) {
      const other = inOtherRepo(id);
      const i = call<{
        number: number;
        title: string;
        state: string;
        url: string;
        labels: { name: string }[];
      }>([
        "issue",
        "view",
        ...(other ? [other[1], "-R", other[0]] : [id]),
        "--json",
        "number,title,state,url,labels",
      ]);
      return {
        id: other ? id : String(i.number),
        title: i.title,
        state: stateOf(i.state),
        labels: i.labels.map((l) => l.name),
        url: i.url,
      };
    },

    blockers(id) {
      return dependencies(id, "blocked_by");
    },

    blocking(id) {
      // A page is 30 by default, and one ticket can block more than that: the
      // ticket in the other repo must not be on a page nobody reads.
      return dependencies(id, "blocking?per_page=100");
    },

    body(id) {
      const other = inOtherRepo(id);
      return (
        call<{ body: string | null }>([
          "issue",
          "view",
          ...(other ? [other[1], "-R", other[0]] : [id]),
          "--json",
          "body",
        ]).body ?? ""
      );
    },

    children(id) {
      // `sub_issues_summary` rides along on the issue object, so the count is
      // free and the listing call only happens for issues that HAVE children.
      // On a repo that uses no sub-issues — most of them — this costs one API
      // call per ticket and never the second.
      const summary = call<{ sub_issues_summary?: { total?: number } }>([
        "api",
        `repos/{owner}/{repo}/issues/${id}`,
        "--jq",
        "{sub_issues_summary}",
      ]).sub_issues_summary;
      if (!summary?.total) return [];
      return call<{ number: number }[]>([
        "api",
        `repos/{owner}/{repo}/issues/${id}/sub_issues`,
        "--jq",
        "[.[] | {number}]",
      ]).map((c) => String(c.number));
    },

    parentClaims() {
      // GitHub's search drops the `##` and matches the word, so this returns
      // every issue with "parent" in its body. That is a superset, which is
      // all the contract asks for: the caller reads the heading itself.
      // Checked against a repo of 84 issues by filtering a full listing
      // locally: 67 carried the heading and the search returned all 67.
      // 1000 is the search API's own ceiling.
      // Search is indexed with a lag (see listReady), so a child filed a
      // moment ago may be missing here. The ones that matter most, the
      // children in the ready set, are found through the ready set's own
      // bodies, which findEpics reads directly, not through this.
      return call<{ number: number; state: string; body: string | null }[]>([
        "issue",
        "list",
        "--state",
        "all",
        "--search",
        '"## Parent" in:body',
        "--limit",
        "1000",
        "--json",
        "number,state,body",
      ]).map((i) => ({
        id: String(i.number),
        state: stateOf(i.state),
        body: i.body ?? "",
      }));
    },

    addBlocker(id, blockerId) {
      // THE PAYLOAD TAKES AN INTERNAL DATABASE ID, NOT AN ISSUE NUMBER, and
      // getting that wrong does not fail — it silently records the WRONG EDGE.
      //
      // The endpoint's one required key is `issue_id`, and every other id in
      // this adapter is an issue number, so `issue_id: 20` is the obvious
      // reading. It is also accepted: probing this on a repo where #19 was the
      // intended blocker returned 201, and the edge it created pointed at
      // `sparklemotion/nokogiri#2` — a stranger's issue from 2008, which is
      // simply what internal id 19 happens to be. Ids are global to GitHub and
      // the endpoint does not require the blocker to be in this repo, so a
      // small number always resolves to SOMETHING, and never to the ticket
      // meant. There is no error to notice, only a dependency on a repository
      // nobody involved has heard of.
      //
      // So the number is resolved through the API first, always. The extra
      // call is the price of the write being the one asked for.
      //
      // A blocker in another repo is resolved under THAT repo's path: under
      // this one, `acme/api#140` would find nothing, or this repo's #140. The
      // edge itself is still posted here, on `id`.
      const other = inOtherRepo(blockerId);
      const internal = call<{ id: number }>([
        "api",
        other
          ? `repos/${other[0]}/issues/${other[1]}`
          : `repos/{owner}/{repo}/issues/${blockerId}`,
        "--jq",
        "{id}",
      ]).id;

      const r = gh([
        "api",
        "--method",
        "POST",
        `repos/{owner}/{repo}/issues/${id}/dependencies/blocked_by`,
        "-F",
        `issue_id=${internal}`,
      ]);
      if (r.ok) return;
      // An edge that is already there is the state this was asked to produce.
      // GitHub reports it as a 422 rather than a no-op; the contract above
      // says that is success, so that two runs of --sync-edges do not differ.
      if (/already been taken/i.test(r.stderr || r.stdout)) return;
      throw failure(
        `could not record #${id} as blocked by ${
          other ? blockerId : `#${blockerId}`
        }:`,
        r,
      );
    },

    close(id, comment) {
      // `gh issue close` prints a confirmation, not JSON — so not `call`.
      const r = gh(["issue", "close", id, "--comment", comment]);
      if (!r.ok) throw failure(`gh issue close ${id} failed:`, r);
    },
  };
}
