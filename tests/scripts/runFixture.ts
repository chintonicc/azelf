import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  azelfCli,
  endConsumers,
  git,
} from "./fixture";

/**
 * What the `sliceRun*.test.ts` files share. They test slice-run.ts end to
 * end: a real dispatcher process against a throwaway consumer, a fake tracker
 * it reads from a file, and a fake resolver.
 *
 * They were one file until it took longer than the rest of the suite together.
 * vitest runs the tests of a file one after the other, and files side by side,
 * so nothing here may be shared between two of them: a name outside the
 * consumer's folder has the pid of the test process in it.
 */

/** Fake sessions a test started, stopped after it. */
export const sessions: Dispatcher[] = [];

/**
 * Ends what each test of the file started, also after a red one. `forget`
 * clears the file's own `c` and `d`: the tests assign those, and nobody can
 * assign an import.
 */
export function endAfterEach(forget: () => void): void {
  afterEach(async () => {
    // First, and not after a dispatcher's or a session's `stop()`: that waits
    // for the round, which a test that failed before it opened its gate has
    // left without an end.
    await endConsumers();
    for (const s of sessions) await s.stop();
    sessions.length = 0;
    forget();
  });
}

/**
 * A fake reviewer's line for keeping its prompt, under a lock because the two
 * axes run at once and a long prompt is more than one write.
 */
export const RECORD_PROMPT =
  'until mkdir ../prompts.lock 2>/dev/null; do sleep 0.01; done; printf "%s\\n=====\\n" "$1" >> ../prompts; rmdir ../prompts.lock';

export const rebaseInProgress = (wt: string) =>
  ["rebase-merge", "rebase-apply"].some((n) =>
    existsSync(git(wt, "rev-parse", "--path-format=absolute", "--git-path", n)),
  );

/** `azelf retry <id>` through the real CLI, from the consumer's main checkout. */
export const azelfRetry = (fx: Consumer, id: string) =>
  azelfCli(fx, "retry", id);

export const azelfRelaunch = (fx: Consumer, ...args: string[]) =>
  azelfCli(fx, "relaunch", ...args);

/** Where the claim on `id` is while a dispatcher has the ticket. */
export const claimOf = (fx: Consumer, id: string) =>
  join(fx.main, ".git", `azelf-run-${id}.lock`);

/**
 * A claim on `id` as another dispatcher leaves one: the lock directory with
 * its owner file, for `pid` as it is running now.
 */
export function holdClaim(
  fx: Consumer,
  id: string,
  pid: number,
  label: string,
) {
  const dir = claimOf(fx, id);
  mkdirSync(dir);
  const started = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();
  writeFileSync(
    join(dir, "owner"),
    `pid=${pid}\nstarted=${started}\nlabel=${label}\nsince=${new Date().toISOString()}\n`,
  );
  return dir;
}
