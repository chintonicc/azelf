#!/usr/bin/env bun
/**
 * Asks the project's `startCheck` whether tickets may start, and ends a check
 * that does not answer.
 *
 * azelf knows labels, blockers and `humanLabel`. It cannot know a project's own
 * conditions. On consumer-b a ticket that touches another person's files needs a
 * line in an approvals file first; one said so in its own text, was started
 * without it, and went to a person half built.
 *
 * Two callers:
 *  - slice-run.ts, which is synchronous and makes one blocking call. It gives
 *    `{ cwd, command, timeoutMs, tickets: [{ id, text }] }` as JSON on stdin, and
 *    gets one line, a `StartAnswer` per ticket, in their order.
 *  - slice-session.sh, for a session a person starts: `--by-hand <ticket>` reads
 *    the config and the ticket itself, prints what the check said, and always
 *    exits 0. The person decided.
 *
 * The command gets the ticket's text on stdin and its id in `SLICE_TICKET`. The
 * text is somebody's prose: it is never an argument and never in a shell string.
 *
 * It leads a process group of its own, and the group is what is signalled, for
 * the reasons in slice-install-run.ts: a `bash -c` that hangs would otherwise
 * leave behind the child it hangs in.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterAwake, awakeClock, spawnFailure } from "./slice-par";

/**
 * `wait` is the check's own no (exit 1), and `failed` a check that gave no
 * answer. Both hold the ticket: a broken check must not let everything through.
 */
export type StartAnswer =
  | { kind: "go" }
  | { kind: "wait"; said: string }
  | { kind: "failed"; how: string; said: string };
export type StartRefusal = Exclude<StartAnswer, { kind: "go" }>;

/** How long one check may take. In seconds, so that a test can wait for it. */
export const startCheckTimeoutMs =
  Number(process.env.SLICE_START_CHECK_SECONDS ?? 60) * 1000;

/** The refusal in one line. */
export function refusalLine(a: StartRefusal): string {
  if (a.kind === "failed") return `startCheck itself failed: ${a.how}`;
  return `startCheck: ${a.said.split("\n")[0] || "no reason given"}`;
}

/** What the check printed, when `refusalLine` has not said all of it. */
export function refusalRest(a: StartRefusal): string[] {
  const lines = a.said === "" ? [] : a.said.split("\n");
  return a.kind === "wait" && lines.length < 2 ? [] : lines;
}

/** Several can be asked at once, so one that hangs does not hold up the others. */
const AT_ONCE = 8;

/** How long a stopped check gets to end on its own, before SIGKILL. */
const KILL_AFTER_MS = 2_000;

/** How long output is waited for once the check has ended: a child can hold it. */
const LEFTOVER_MS = 2_000;

/** What is kept of a check's output, in characters. */
const OUTPUT_BUDGET = 64 * 1024;

type Asked = { id: string; text: string };

const live = new Set<ChildProcess>();

/** Signals a check and everything in its group. False: nothing is left. */
function signal(child: ChildProcess, sig: NodeJS.Signals | 0): boolean {
  if (!child.pid) return false;
  try {
    process.kill(-child.pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** Ends a check and its children: SIGTERM, a grace, then SIGKILL. */
async function stop(child: ChildProcess): Promise<void> {
  signal(child, "SIGTERM");
  const end = Date.now() + KILL_AFTER_MS;
  while (signal(child, 0) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (signal(child, 0)) signal(child, "SIGKILL");
}

/** Its output as it goes to a terminal: no escape sequences, no blank ends. */
export const printable = (s: string): string =>
  s
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the same
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]+/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/^\n+/, "")
    .trimEnd();

function ask(
  { id, text }: Asked,
  command: string[],
  cwd: string,
  timeoutMs: number,
  look: ReturnType<typeof awakeClock>,
): Promise<StartAnswer> {
  return new Promise((resolve) => {
    const [bin, ...args] = command;
    let out = "";
    let cut = false;
    const said = () => printable(out) + (cut ? "\n(… the rest is cut)" : "");
    const notStarted = (e: unknown) =>
      resolve({
        kind: "failed",
        how: `it could not be started — ${spawnFailure(e)}`,
        said: "",
      });
    let child: ChildProcess;
    try {
      child = spawn(bin as string, args, {
        cwd,
        // `cwd` moves the process and leaves PWD naming the caller's directory.
        env: { ...process.env, PWD: cwd, SLICE_TICKET: id },
        stdio: "pipe",
        detached: true,
      });
    } catch (e) {
      notStarted(e);
      return;
    }
    live.add(child);
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8");
      stream?.on("data", (d: string) => {
        if (out.length + d.length > OUTPUT_BUDGET) cut = true;
        out += d.slice(0, OUTPUT_BUDGET - out.length);
      });
    }
    // A check need not read the ticket. Writing to one that has ended is EPIPE.
    child.stdin?.on("error", () => {});
    child.stdin?.end(text);

    let timedOut = false;
    let ended = false;
    const end = (code: number | null, sig: string | null) => {
      if (ended || timedOut) return;
      ended = true;
      live.delete(child);
      if (code === 0) resolve({ kind: "go" });
      else if (code === 1) resolve({ kind: "wait", said: said() });
      else {
        const how = code === null ? `it ended on ${sig}` : `it exited ${code}`;
        resolve({ kind: "failed", how, said: said() });
      }
    };
    const cancelLimit = afterAwake(timeoutMs, look, () => {
      timedOut = true;
      stop(child).then(() => {
        live.delete(child);
        resolve({
          kind: "failed",
          how: `no answer within ${Math.round(
            timeoutMs / 1000,
          )} s, so it was stopped`,
          said: said(),
        });
      });
    });
    child.on("error", (e) => {
      cancelLimit();
      live.delete(child);
      notStarted(e);
    });
    child.on("exit", (code, sig) => {
      cancelLimit();
      setTimeout(() => end(code, sig), LEFTOVER_MS);
    });
    child.on("close", (code, sig) => end(code, sig));
  });
}

async function askAll(
  asked: Asked[],
  command: string[],
  cwd: string,
  timeoutMs: number,
): Promise<StartAnswer[]> {
  // Ctrl-C reaches this process and not a check, which has its own group. Then
  // this one ends of the same signal, which is what tells slice-run.ts that a
  // person stopped it.
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(sig, () => {
      stopping = true;
      Promise.all([...live].map(stop)).then(() =>
        process.kill(process.pid, sig),
      );
    });
  }
  const look = awakeClock();
  const answers: StartAnswer[] = [];
  const waiting = [...asked.entries()];
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      if (stopping) return;
      const [i, t] = next;
      answers[i] = await ask(t, command, cwd, timeoutMs, look);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  // What a stopped check said is no answer. The handler above ends the process.
  if (stopping) await new Promise(() => {});
  return answers;
}

/** For slice-session.sh. Loaded here, because the other caller has no config. */
async function byHand(id: string): Promise<void> {
  const { config, ref, repoRoot, tracker } = await import("./slice-config");
  const { errorLine, ticketBrief } = await import("./slice-tracker");
  let text: string;
  try {
    text = ticketBrief(tracker, id);
  } catch (e) {
    console.log(
      `⚠ startCheck was not asked: couldn't read ${ref(id)} from ${
        tracker.name
      }: ${errorLine(e)}`,
    );
    return;
  }
  const [answer] = await askAll(
    [{ id, text }],
    config.startCheck ?? [],
    repoRoot,
    startCheckTimeoutMs,
  );
  if (!answer || answer.kind === "go") {
    console.log(`✓ startCheck lets ${ref(id)} start`);
    return;
  }
  console.log(`⚠ a run would let ${ref(id)} wait — ${refusalLine(answer)}`);
  for (const line of refusalRest(answer)) console.log(`    ${line}`);
  console.log("  Going on: you started it by hand.");
}

if (import.meta.main) {
  const [mode, id] = process.argv.slice(2);
  let line = "";
  if (mode === "--by-hand" && id) {
    await byHand(id);
  } else {
    const { cwd, command, timeoutMs, tickets } = JSON.parse(
      readFileSync(0, "utf8"),
    ) as {
      cwd: string;
      command: string[];
      timeoutMs: number;
      tickets: Asked[];
    };
    line = `${JSON.stringify(
      await askAll(tickets, command, cwd, timeoutMs),
    )}\n`;
  }
  // An exit, not the end of the work: the clock and a pipe that a check's
  // leftover still holds would keep this process, and the caller, waiting.
  process.stdout.write(line, () => process.exit(0));
}
