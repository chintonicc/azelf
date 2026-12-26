#!/usr/bin/env bun
/**
 * Runs an install step under a time limit, and ends it with everything it
 * started when the limit is reached.
 *
 *   bun slice-install-run.ts <dir> <minutes> <attempts> <command> [<arg> …]
 *
 * `minutes` is the limit of one attempt, `0` for none. Exits with the install's
 * own code, or 124 (`INSTALL_TIMED_OUT`) when the last attempt ran out of time.
 * Only a timeout is tried again: an install that says no says it again.
 *
 * WHY THIS EXISTS
 * ---------------
 * The prep runs inside the dispatcher's round. On consumer-a `bun install` sat
 * for 30 minutes on a stalled registry connection; nothing was printed and no
 * round went on until someone killed it by hand. The next install took 3 s,
 * which is why one more try is worth it at the prep.
 *
 * A process of its own, because both callers block on it: slice-session.sh is
 * bash, where a `timeout` command is not on every macOS, and slice-run.ts is
 * synchronous. `spawnSync`'s own timeout ends the one process and leaves its
 * children: a hung postinstall would go on writing into a worktree that is
 * being removed.
 *
 * WHY A PROCESS GROUP
 * -------------------
 * With a limit, the install leads a group of its own, and the group is what is
 * signalled. That reaches a child whose parent has already gone, which a walk
 * down the process tree does not. The price: the group has no terminal, so
 * Ctrl-C does not reach it and is passed on below, and a prompt that opens
 * /dev/tty (ssh asking for a passphrase) fails instead of asking. Without a
 * limit the install stays in the caller's group, as it always was.
 *
 * Callers start this in azelf's own directory, not in `dir`: bun reads
 * `bunfig.toml` and `.env` where it starts, and a worktree's `preload` may name
 * a package this very step is about to install.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { INSTALL_TIMED_OUT, installName, minutesText } from "./slice-install";
import { spawnFailure } from "./slice-par";

/** How long a stopped install gets to end on its own, before SIGKILL. */
const KILL_AFTER_MS = 5_000;
/** The longest delay a timer takes. A longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const [dir = "", minutesArg, attemptsArg, bin = "", ...args] =
  process.argv.slice(2);
const minutes = Number(minutesArg);
const attempts = Number(attemptsArg);
if (!bin || !(minutes >= 0) || !(attempts >= 1)) {
  console.error(
    "usage: slice-install-run.ts <dir> <minutes> <attempts> <command> [<arg> …]",
  );
  process.exit(64);
}
const name = installName([bin, ...args]);
const grouped = minutes > 0;
let child: ChildProcess | undefined;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Signals the install, its whole group when it has one. False: nothing is left. */
function signal(sig: NodeJS.Signals | 0): boolean {
  if (!child?.pid) return false;
  try {
    process.kill(grouped ? -child.pid : child.pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** Ends the install and its children: `sig`, a grace, then SIGKILL. */
async function stop(sig: NodeJS.Signals): Promise<void> {
  signal(sig);
  const end = Date.now() + KILL_AFTER_MS;
  while (signal(0)) {
    if (Date.now() > end) {
      signal("SIGKILL");
      // Gone for good only once the kernel has taken them down.
      for (let i = 0; i < 20 && signal(0); i++) await sleep(50);
      return;
    }
    await sleep(50);
  }
}

/** The install's exit code, or null when it ran out of time and was stopped. */
function attempt(): Promise<number | null> {
  return new Promise((resolve) => {
    let timedOut = false;
    const notStarted = (e: unknown) => {
      console.error(
        `error: '${name}' could not be started: ${spawnFailure(e)}`,
      );
      resolve(127);
    };
    let c: ChildProcess;
    try {
      c = spawn(bin, args, {
        cwd: dir,
        // `cwd` moves the process and leaves PWD naming the caller's directory.
        env: { ...process.env, PWD: dir },
        stdio: "inherit",
        detached: grouped,
      });
    } catch (e) {
      // Some failures are thrown and not an event: a `dir` that is a file.
      notStarted(e);
      return;
    }
    child = c;
    const timer = grouped
      ? setTimeout(
          () => {
            timedOut = true;
            stop("SIGTERM").then(() => resolve(null));
          },
          Math.min(minutes * 60_000, MAX_TIMER_MS),
        )
      : undefined;
    c.on("error", (e) => {
      clearTimeout(timer);
      notStarted(e);
    });
    c.on("exit", (code) => {
      clearTimeout(timer);
      // A signal of someone else's is a failure like any other.
      if (!timedOut) resolve(code ?? 1);
    });
  });
}

// Ctrl-C, a closed tab, a run that is being stopped: the install goes too, and
// then this process ends of the same signal, because that is what tells the
// caller's shell and slice-run.ts that a person stopped it.
let stopping = false;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    stop(sig).then(() => {
      process.removeAllListeners(sig);
      process.kill(process.pid, sig);
    });
  });
}

for (let n = 1; ; n++) {
  const code = await attempt();
  // The signal handler above ends the process, once the group is gone.
  if (stopping) await new Promise(() => {});
  if (code !== null) process.exit(code);
  const again = n < attempts;
  console.error(
    `${
      again ? "warning" : "error"
    }: '${name}' was still running after ${minutesText(
      minutes,
    )} (installTimeoutMinutes) — stopped it and its child processes${
      again ? ", trying once more …" : n > 1 ? ", for the second time" : ""
    }`,
  );
  if (!again) process.exit(INSTALL_TIMED_OUT);
}
