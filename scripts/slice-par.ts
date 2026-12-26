#!/usr/bin/env bun
/**
 * Runs several commands at once, and answers when all of them have ended.
 *
 * `tryLand` and everything under it are synchronous, and making them async to
 * save a minute per land would be the wrong trade. So the dispatcher makes one
 * blocking call to this, and nothing around that call changes. It knows nothing
 * about what it runs.
 *
 * Takes `{ cwd, timeoutMs, gapMs?, commands: string[][] }` as JSON on stdin.
 * Prints `[{ ok, out, status, stoppedMs? }]` as one line, in the order of
 * `commands`. `out` is what `run()` gives in slice-run.ts: stdout, then stderr,
 * trimmed, and the reason when there is one. A command that cannot start or runs
 * out of time is a failed answer, and leaves the others alone.
 *
 * `timeoutMs` is time in which this process ran. A sleeping Mac, or a stop, of
 * `gapMs` or more does not count towards it, and is reported as `stoppedMs` on
 * each command it fell into. What to make of that is the caller's business.
 *
 * It always answers: a command over its limit is killed, and what a killed one
 * left behind is not waited for. So the caller needs no limit of its own, which
 * could only end this call while the Mac sleeps.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

export type ParResult = {
  ok: boolean;
  out: string;
  status: number | null;
  /** How long this process was stopped while the command ran, when it was. */
  stoppedMs?: number;
};

/** How long a timed-out command gets to end on SIGTERM, before SIGKILL. */
const KILL_AFTER_MS = 10_000;

/**
 * How long a killed command's output is waited for once it is gone. A process it
 * started can hold the pipe open for as long as it likes.
 */
const LEFTOVER_MS = 2_000;

/** How often the clock is looked at. */
const TICK_MS = 250;

/**
 * A look this much later than the one before it was a gap. Short, because
 * sleeps are: of the 942 in one Mac's `pmset -g log` (a week, 2026-12-26), 540
 * lasted 10 to 60 seconds. A machine so busy that a timer comes this late is
 * taken for one too: it costs one more try, and only when the command failed.
 */
const GAP_MS = 5_000;

/** The longest delay a timer takes. A longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type AwakeTime = { ranMs: number; stoppedMs: number };

/**
 * How long this process has run, and how long it was stopped, since now. The
 * clock looks by itself while it is there, which keeps the process alive: end it
 * with `process.exit`.
 *
 * By the wall clock: `performance.now()` stands still while a Mac sleeps, so it
 * cannot see a gap. A wall clock set back counts as no time at all.
 */
export function awakeClock(gapMs = GAP_MS): () => AwakeTime {
  let last = Date.now();
  let ranMs = 0;
  let stoppedMs = 0;
  const look = () => {
    const now = Date.now();
    const since = Math.max(0, now - last);
    last = now;
    if (since - TICK_MS >= gapMs) {
      ranMs += TICK_MS;
      stoppedMs += since - TICK_MS;
    } else {
      ranMs += since;
    }
    return { ranMs, stoppedMs };
  };
  setInterval(look, TICK_MS);
  return look;
}

/**
 * Calls `fn` once this process has run for `ms` more by `look`, and returns what
 * cancels that. A timer goes on while the Mac sleeps, so when it fires the time
 * may not be used up: then it is set again, for what is left.
 */
export function afterAwake(
  ms: number,
  look: () => AwakeTime,
  fn: (time: AwakeTime) => void,
): () => void {
  const until = look().ranMs + ms;
  let timer: ReturnType<typeof setTimeout>;
  const wait = (left: number) => {
    timer = setTimeout(
      () => {
        const time = look();
        if (time.ranMs < until) wait(until - time.ranMs);
        else fn(time);
      },
      Math.min(left, MAX_TIMER_MS),
    );
  };
  wait(ms);
  return () => clearTimeout(timer);
}

/**
 * The line a failed spawn is worth: its first, with its code. An argument list
 * over the limit, a NUL, a missing binary.
 */
export function spawnFailure(e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  const message = (err?.message ?? String(e)).split("\n")[0] ?? "";
  const line =
    err?.code && !message.includes(err.code)
      ? `${err.code}: ${message}`
      : message;
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

function one(
  cmd: string[],
  cwd: string,
  timeoutMs: number,
  look: ReturnType<typeof awakeClock>,
): Promise<ParResult> {
  return new Promise((resolve) => {
    const [bin, ...args] = cmd;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin as string, args, { cwd, stdio: "pipe" });
    } catch (e) {
      resolve({ ok: false, out: spawnFailure(e), status: null });
      return;
    }
    child.stdin?.end();
    let stdout = "";
    let stderr = "";
    // Decoded by the stream: a character split across two chunks stays whole.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d) => {
      stdout += d;
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });
    let reason = "";
    let stoppedMs = 0;
    let killer: ReturnType<typeof setTimeout> | undefined;
    let leftover: ReturnType<typeof setTimeout> | undefined;
    const end = (status: number | null, why: string) => {
      cancelLimit();
      clearTimeout(killer);
      clearTimeout(leftover);
      // Looked at here too: after a gap, the command's end can be the first
      // thing this process hears of. A gap after the limit cut nothing.
      if (!reason) stoppedMs = look().stoppedMs;
      const out = [`${stdout}${stderr}`.trim(), reason || why]
        .filter(Boolean)
        .join("\n");
      resolve({
        ok: status === 0 && !reason,
        out,
        status,
        ...(stoppedMs > 0 ? { stoppedMs } : {}),
      });
    };
    const letGo = () => {
      leftover ??= setTimeout(() => end(child.exitCode, ""), LEFTOVER_MS);
    };
    const cancelLimit = afterAwake(timeoutMs, look, (time) => {
      stoppedMs = time.stoppedMs;
      reason = `timed out after ${Math.round(timeoutMs / 1000)} s`;
      if (child.exitCode !== null || child.signalCode !== null) {
        letGo();
        return;
      }
      child.kill("SIGTERM");
      killer = setTimeout(() => {
        child.kill("SIGKILL");
        letGo();
      }, KILL_AFTER_MS);
    });
    child.on("exit", () => {
      if (reason) letGo();
    });
    child.on("error", (e) => end(null, spawnFailure(e)));
    child.on("close", (code) => end(code, ""));
  });
}

if (import.meta.main) {
  const { cwd, timeoutMs, gapMs, commands } = JSON.parse(
    readFileSync(0, "utf8"),
  ) as {
    cwd: string;
    timeoutMs: number;
    gapMs?: number;
    commands: string[][];
  };
  const look = awakeClock(gapMs);
  Promise.all(commands.map((c) => one(c, cwd, timeoutMs, look))).then(
    (results) => {
      // An exit, not the end of the work: a pipe someone still holds would
      // keep this process, and the caller, waiting.
      process.stdout.write(`${JSON.stringify(results)}\n`, () =>
        process.exit(0),
      );
    },
  );
}
