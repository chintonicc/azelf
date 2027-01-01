/**
 * A lock that every process working on one repo can see: the land lock
 * (`slice-land.sh`, `slice-push-main.sh`) and the gate lock (`gatesPass` in
 * slice-run.ts). And the gate slots, which the runs of all repos on one machine
 * share (`tryTakeGateSlot`).
 *
 *   bun slice-lock.ts acquire <dir> --pid <n> --label <who> --what <land> [--wait <seconds>]
 *   bun slice-lock.ts release <dir> --pid <n>
 *   bun slice-lock.ts land-dir <checkout>     where the land lock of that checkout's remote lives
 *   bun slice-lock.ts next-land-dir <checkout>  where the reservation beside it lives
 *
 * WHY THIS EXISTS
 * ---------------
 * Two dispatchers ran on one consumer-a checkout for a day. Each landed one
 * slice per round, which serialises its own lands and nobody else's: five of
 * them fast-forwarded one master in one main checkout, and two `git merge`s
 * contending for `index.lock` fail as a git error rather than as the clean
 * "diverged" refusal a parked land knows how to retry. And each ran its gates
 * on top of the other's, at a load average near 30, where a 5-second test
 * timeout parked three green slices that never touched the code under test.
 *
 * THE SHAPE
 * ---------
 * The DB lock's (db-lock.sh): a directory with an owner file inside, in a
 * place every contender can already see — the common git dir for the gate
 * lock, which every worktree of the repo shares; a directory under the home
 * directory keyed by the remote for the land lock, which every clone of the
 * remote shares (see `landLockDir`). Three differences, each because these
 * locks are held by processes rather than by branches:
 *
 *  - It is taken WHOLE. The owner file is written into a private directory
 *    first and the directory is renamed into place, so a lock never exists
 *    without its owner. rename(2) of a directory fails onto a non-empty one,
 *    which makes it as atomic as mkdir.
 *  - A holder that is no longer running is taken over, with a line saying so.
 *    "Running" is the pid AND its start time as `ps` reports it, because pids
 *    are reused and a lock left by a crash a day ago would otherwise be held
 *    by whatever process drew that number next.
 *  - Taking it waits. Both callers are about to spend seconds to minutes on
 *    something that must not overlap, and have nothing else to do meanwhile.
 *
 * The takeover moves the dead holder's directory aside before deleting it, and
 * checks that what it moved is the lock it judged dead: two waiters can both
 * see one dead holder, and the slower one would otherwise delete the faster
 * one's fresh lock. What it cannot close is a third process placing a lock in
 * the instant between that move and the move back; that needs a dead holder
 * and three contenders inside a few microseconds, and costs one git error.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Origin's URL as a key: the spelling `git remote get-url origin` prints,
 * less a trailing slash and `.git`, which two clones of one remote differ in
 * for no reason. The ssh and https spellings of one remote are two keys;
 * that is said in the README rather than guessed at here.
 */
export const remoteKey = (url: string) =>
  url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");

/** Where the locks are that more than one checkout on this machine shares. */
const locksRoot = () =>
  process.env.AZELF_LOCKS_DIR || join(homedir(), ".azelf", "locks");

/**
 * Where the land lock lives, for the repo `checkout` is in (any directory
 * git resolves: the main checkout, a worktree, the common git dir).
 *
 * Under the home directory and keyed by origin's URL, not in the common git
 * dir: what a land serialises is PUSHES to one remote, and the clones of that
 * remote on one machine do not share a git dir. The dispatcher's clone and a
 * clone someone merges in by hand did not see each other's lock, and a push
 * from the second while the first was landing was the race Phase 1 of the
 * stale-base plan undid after the fact. One directory per remote, which both
 * see, makes the second wait instead. `AZELF_LOCKS_DIR` moves the root (the
 * tests set it); a repo without an origin keeps the lock in its common git
 * dir, where there is nothing else to share it with.
 */
export function landLockDir(checkout: string): string {
  const common = spawnSync(
    "git",
    ["-C", checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8" },
  );
  const commonDir =
    common.status === 0 && common.stdout.trim()
      ? common.stdout.trim()
      : checkout;
  const r = spawnSync("git", ["-C", checkout, "remote", "get-url", "origin"], {
    encoding: "utf8",
  });
  const url = r.status === 0 ? remoteKey(r.stdout) : "";
  if (!url) return join(commonDir, "azelf-land.lock");
  const key = createHash("sha256").update(url).digest("hex").slice(0, 12);
  const dir = join(locksRoot(), key);
  mkdirSync(dir, { recursive: true });
  return join(dir, "land");
}

/**
 * The reservation beside the land lock: who is on their way from rebase to land.
 * A land takes seconds and is what `landLockDir` serialises; the rebase, gates
 * and review before it take minutes, and another run's land throws all of them
 * away. Keyed by the remote the same way, so every clone sees it. See
 * `reserveLand` in slice-run.ts.
 */
export const nextLandDir = (checkout: string): string =>
  `${landLockDir(checkout)}-next`;

export type Owner = {
  pid: number;
  /** `processStart(pid)` when the lock was taken; empty if ps could not say. */
  started: string;
  /** Who holds it, in the caller's words: `ticket/41`, `#31`. */
  label: string;
  /** When it was taken, ISO. */
  since: string;
  /**
   * Only on a dispatcher's ticket claims: the requests its run reads
   * (slice-steer.ts). Absent on one taken by an azelf that read none.
   */
  reads?: string[];
};

/** `ps -o lstart=` for `pid` under `env`, or null when it is not running. */
function lstart(pid: number, env: NodeJS.ProcessEnv): string | null {
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env,
  });
  const out = (r.stdout ?? "").trim();
  return r.status === 0 && out ? out : null;
}

/**
 * When `pid` started, as `ps` prints it, or null when it is not running.
 *
 * In a fixed locale: `ps` writes the date in its caller's (`Mon Dec 28` or
 * `Mo. 28 Dez.`), and the text is compared by processes that need not share
 * one. `C` prints what `en_US` does.
 */
export const processStart = (pid: number): string | null =>
  lstart(pid, { ...process.env, LC_ALL: "C" });

/**
 * Is the process that took the lock still the one running under its pid?
 * EPERM from `kill 0` is a live process owned by someone else. A start time
 * ps cannot read is not evidence either way, so it does not decide.
 */
export function isRunning(o: Owner): boolean {
  try {
    process.kill(o.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (!o.started) return true;
  const now = processStart(o.pid);
  if (now === null || now === o.started) return true;
  // A lock from before the locale was fixed has the text of its holder's. If
  // that is this process's locale too, the lock was alive, and still is.
  return lstart(o.pid, process.env) === o.started;
}

/**
 * The owner file, or `null` for a lock without a readable one, or `undefined`
 * when there is no lock at all.
 */
export function readOwner(dir: string): Owner | null | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, "owner"), "utf8");
  } catch {
    return existsSync(dir) ? null : undefined;
  }
  return parseOwner(text);
}

/** An owner file's text, or `null` when it names no pid. */
export function parseOwner(text: string): Owner | null {
  const field = (k: string) =>
    text.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1] ?? "";
  const pid = Number(field("pid"));
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const reads = field("reads");
  return {
    pid,
    started: field("started"),
    label: field("label"),
    since: field("since"),
    ...(reads ? { reads: reads.split(" ") } : {}),
  };
}

const sameOwner = (a: Owner | null | undefined, b: Owner | null | undefined) =>
  a === b || (!!a && !!b && a.pid === b.pid && a.since === b.since);

/** What an owner file holds. Also the shape of slice-run's `azelf-resolver`. */
export const formatOwner = (o: Owner) =>
  `pid=${o.pid}\nstarted=${o.started}\nlabel=${o.label}\nsince=${o.since}\n${
    o.reads?.length ? `reads=${o.reads.join(" ")}\n` : ""
  }`;

/** rename(2), answering false when something is already at `to`. */
function renameOnto(from: string, to: string): boolean {
  try {
    renameSync(from, to);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOTEMPTY" || code === "EEXIST") return false;
    throw e;
  }
}

let seq = 0;
const aside = (dir: string, why: string) =>
  `${dir}.${why}-${process.pid}-${Date.now()}-${seq++}`;

export type Attempt =
  | { taken: true; tookOver?: Owner | null }
  | { taken: false; holder: Owner | null };

/** One try, never waiting. */
export function tryTake(dir: string, me: Owner): Attempt {
  const mine = aside(dir, "take");
  mkdirSync(mine);
  writeFileSync(join(mine, "owner"), formatOwner(me));
  let tookOver: Owner | null | undefined;
  try {
    // Twice at most: once as found, and once more after moving a dead
    // holder aside.
    for (let i = 0; i < 2; i++) {
      if (renameOnto(mine, dir)) {
        return tookOver === undefined
          ? { taken: true }
          : { taken: true, tookOver };
      }
      const holder = readOwner(dir);
      // Released between the rename and the read: go again.
      if (holder === undefined) continue;
      if (holder && isRunning(holder)) return { taken: false, holder };
      const grave = aside(dir, "gone");
      try {
        renameSync(dir, grave);
      } catch {
        // Someone else moved it first. The next poll sees who won.
        return { taken: false, holder };
      }
      const moved = readOwner(grave);
      if (!sameOwner(moved, holder)) {
        // It changed hands between the read and the move: a live lock. Back
        // it goes, and it is that holder we are waiting for.
        renameOnto(grave, dir);
        return { taken: false, holder: moved ?? null };
      }
      rmSync(grave, { recursive: true, force: true });
      tookOver = holder;
    }
    return { taken: false, holder: readOwner(dir) ?? null };
  } finally {
    rmSync(mine, { recursive: true, force: true });
  }
}

export type SlotAttempt =
  | { taken: true; dir: string; tookOver?: Owner | null }
  | { taken: false; holders: Owner[] };

/**
 * One try, never waiting, for one of the machine's gate slots: the right to run
 * the gates of a land while fewer than `limit` other lands do, in whatever repo.
 * `release` gives it back, with the `dir` it answers.
 *
 * Each slot is a lock of its own, `gate-slots/1` and so on. Two runs with the same
 * limit share that many of them and no more, so they cannot pass it together.
 * Those above `limit` are counted too: a run with a higher number in its config
 * took them, and its suite is as much work for the machine. Two runs with
 * different limits that try at the same instant can both get one; that is one
 * suite too many, once.
 */
export function tryTakeGateSlot(me: Owner, limit: number): SlotAttempt {
  const root = join(locksRoot(), "gate-slots");
  mkdirSync(root, { recursive: true });
  const held = new Map<number, Owner>();
  for (const name of readdirSync(root)) {
    // Not what `aside` names: a slot on its way in or out.
    if (!/^[1-9]\d*$/.test(name)) continue;
    const holder = readOwner(join(root, name));
    if (holder && isRunning(holder)) held.set(Number(name), holder);
  }
  for (let n = 1; n <= limit && held.size < limit; n++) {
    if (held.has(n)) continue;
    const dir = join(root, String(n));
    const a = tryTake(dir, me);
    if (a.taken) return { ...a, dir };
    // Someone was faster.
    if (a.holder) held.set(n, a.holder);
  }
  return { taken: false, holders: [...held.values()] };
}

const sleep = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export type AcquireOptions = {
  pid: number;
  label: string;
  /** How long to wait for a live holder; forever when absent. */
  waitMs?: number;
  pollMs?: number;
  /** Called once per holder waited on. */
  onWait?: (holder: Owner | null) => void;
  /** Called when a holder that is no longer running was replaced. */
  onTakeover?: (gone: Owner | null) => void;
};

/**
 * Take the lock, waiting while someone else holds it. Synchronous, because
 * the dispatcher's gates are: a round that is waiting for another run's
 * gates is blocked exactly as long as it would be running its own.
 */
export function acquire(
  dir: string,
  opts: AcquireOptions,
): { ok: true } | { ok: false; holder: Owner | null } {
  const me: Owner = {
    pid: opts.pid,
    started: processStart(opts.pid) ?? "",
    label: opts.label,
    since: new Date().toISOString(),
  };
  const deadline = Date.now() + (opts.waitMs ?? Number.POSITIVE_INFINITY);
  let told: Owner | null | undefined;
  for (;;) {
    const a = tryTake(dir, me);
    if (a.taken) {
      if (a.tookOver !== undefined) opts.onTakeover?.(a.tookOver);
      return { ok: true };
    }
    if (told === undefined || !sameOwner(told, a.holder)) {
      told = a.holder;
      opts.onWait?.(a.holder);
    }
    if (Date.now() >= deadline) return { ok: false, holder: a.holder };
    sleep(Math.min(opts.pollMs ?? 1000, Math.max(0, deadline - Date.now())));
  }
}

/**
 * Give it back, if `pid` holds it. Moved aside before it is deleted, so a
 * waiter's rename can never land in a half-deleted directory.
 */
export function release(dir: string, pid: number): boolean {
  const o = readOwner(dir);
  if (!o || o.pid !== pid) return false;
  const gone = aside(dir, "released");
  try {
    renameSync(dir, gone);
  } catch {
    return false;
  }
  rmSync(gone, { recursive: true, force: true });
  return true;
}

// ─── the command line, for slice-land.sh ─────────────────────────────────

/** Local wall-clock time, which is what the person reading the line has. */
const clock = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "?"
    : d.toLocaleTimeString("en-GB", { hour12: false });
};

function cli(argv: string[]): number {
  const [verb, dir] = argv;
  if (verb === "land-dir") {
    if (!dir || argv.length !== 2) return usage();
    console.log(landLockDir(dir));
    return 0;
  }
  if (verb === "next-land-dir") {
    if (!dir || argv.length !== 2) return usage();
    console.log(nextLandDir(dir));
    return 0;
  }
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const pid = Number(value("--pid"));
  if (!dir || !Number.isInteger(pid) || pid <= 0) return usage();
  if (verb === "release") {
    release(dir, pid);
    return 0;
  }
  if (verb !== "acquire") return usage();
  const label = value("--label") ?? "?";
  const what = value("--what") ?? "work";
  const wait = value("--wait");
  const waitMs = wait === undefined ? undefined : Number(wait) * 1000;
  if (waitMs !== undefined && !(waitMs >= 0)) return usage();
  const who = (h: Owner | null) =>
    h
      ? `${h.label}'s ${what} (pid ${h.pid}, since ${clock(h.since)})`
      : `an ownerless ${what} lock`;
  const r = acquire(dir, {
    pid,
    label,
    waitMs,
    onWait: (h) => console.log(`  waiting for ${who(h)} …`),
    onTakeover: (h) =>
      console.log(
        h
          ? `  took over the ${what} lock from ${h.label} (pid ${h.pid}) — that process is no longer running`
          : `  took over an ownerless ${what} lock`,
      ),
  });
  if (r.ok) return 0;
  console.error(`error: gave up after ${wait}s waiting for ${who(r.holder)}.`);
  console.error(
    `       once that process has exited its lock is taken over: ${dir}`,
  );
  return 1;
}

function usage(): number {
  console.error(
    "usage: slice-lock.ts acquire <dir> --pid <n> --label <who> --what <what> [--wait <seconds>]",
  );
  console.error("       slice-lock.ts release <dir> --pid <n>");
  console.error("       slice-lock.ts land-dir <checkout>");
  console.error("       slice-lock.ts next-land-dir <checkout>");
  return 64;
}

if (import.meta.main) process.exit(cli(process.argv.slice(2)));
