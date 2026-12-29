/**
 * The install step of a slice worktree: what runs after a prep, and again after
 * a rebase that brought a new manifest or lockfile from the base branch.
 *
 *   import { installFor } from "./slice-install";
 *   installFor(config.install, worktree, "prep")   # → { argv, why }
 *
 * WHY THIS IS NOT `bun install`
 * -----------------------------
 * It was, unconditionally, in both places — slice-session.sh after the prep and
 * slice-run.ts after a rebase. That was right for the project this was extracted
 * from (a bun project) and wrong for the next two:
 *
 *  - A Python repo has no package.json. `bun install` there exits 1 ("could not
 *    find a package.json file to install from"), and slice-session.sh read that
 *    as a failed prep: every session in that repo died before its ticket was
 *    written.
 *  - An npm repo has package-lock.json and no bun.lock. `bun install` migrates
 *    the lockfile and writes a bun.lock the repo does not track, so the worktree
 *    was dirty before the agent typed a character — slice-done.sh refuses a dirty
 *    tree — and the dependencies it resolved were not the ones `npm ci` would
 *    have, so the gates judged a tree the CI never sees.
 *
 * So the lockfile decides, and the consumer can say otherwise in `install`.
 * A `package.json` with no lockfile at all still gets bun: it is the one tool
 * azelf already requires on PATH, where npm, pnpm and yarn may not be there.
 * It gets the frozen form, because it has no lockfile to keep and the plain one
 * would write one.
 *
 * TWO PHASES, ONE RULE
 * --------------------
 * An install never changes a lockfile that was reviewed. A worktree that was
 * just cut has the base's, and after a `reinstall` it has what the rebase
 * brought and the gates are about to judge. So bun gets `--frozen-lockfile` in
 * both, and `npm ci`, `pnpm --frozen-lockfile` and `yarn --frozen-lockfile` are
 * frozen by construction. A configured `install` is used as given in both
 * phases: the consumer knows.
 *
 * bun's plain install was the prep's until bun 1.5.0, because on a lockfile that
 * matches it wrote nothing. On consumer-a 1.5.0 rewrote a bun.lockb that
 * matched, dropping 641 entries nothing used, and slice-done.sh refused the
 * slice for a file its session never touched.
 *
 * What is left of the plain form is `unfrozen`, for a prep only. It may run over
 * a worktree whose session has changed package.json and not the lockfile yet.
 * The frozen form exits 1 there, and the ticket could not be started again.
 * slice-session.sh falls back to `unfrozen` in that case and in no other.
 *
 * WHEN THE LOCKFILE DOES NOT MATCH
 * --------------------------------
 * A slice that changed package.json and not the lockfile is stopped at its land
 * (`lockfileRed` in slice-run.ts). On a base that is broken all the same, a prep
 * of a new worktree fails with PREP_BASE_STALE, and the dispatcher starts nothing
 * new until the base has moved. A worktree that is there already is installed
 * with `unsaved` (`frozenBun`), so that its slice can go on and land.
 */

import { existsSync } from "node:fs";
import { basename, join } from "node:path";

export type InstallPhase = "prep" | "reinstall";

/** The command, and where it came from — for the line the prep prints. */
export type InstallChoice = {
  /** argv; `[]` means there is nothing to install. */
  argv: string[];
  why: string;
  /**
   * What a prep runs in place of `argv` when the slice changed a package.json
   * and the lockfile does not have that yet. Absent when there is no such form.
   */
  unfrozen?: string[];
};

/**
 * The files whose change on the base means a worktree's install is stale: the
 * manifest, and every lockfile a package manager this file knows would read.
 */
export const INSTALL_MANIFESTS: ReadonlySet<string> = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

/** What the lockfile in `dir` says, for `phase`. */
export function detectInstall(dir: string, phase: InstallPhase): InstallChoice {
  const at = (f: string): boolean => existsSync(join(dir, f));
  if (!at("package.json")) {
    return { argv: [], why: "no package.json — nothing to install" };
  }
  if (at("bun.lock") || at("bun.lockb")) {
    return {
      argv: ["bun", "install", "--frozen-lockfile"],
      why: at("bun.lock") ? "bun.lock" : "bun.lockb",
      ...(phase === "prep" ? { unfrozen: ["bun", "install"] } : {}),
    };
  }
  if (at("pnpm-lock.yaml")) {
    return {
      argv: ["pnpm", "install", "--frozen-lockfile"],
      why: "pnpm-lock.yaml",
    };
  }
  if (at("yarn.lock")) {
    return { argv: ["yarn", "install", "--frozen-lockfile"], why: "yarn.lock" };
  }
  if (at("package-lock.json")) {
    return { argv: ["npm", "ci"], why: "package-lock.json" };
  }
  // Frozen, and with no way back. With no lockfile at all it installs and writes no
  // lockfile (bun 1.3.5). The plain form wrote a bun.lock that git does not
  // track, so the prep left a dirty worktree, which slice-done.sh refuses, and
  // the reinstall changed the tree the gates were about to judge.
  return {
    argv: ["bun", "install", "--frozen-lockfile"],
    why: "package.json without a lockfile — bun, which azelf already requires",
  };
}

/**
 * The install step for a worktree: the consumer's `install` when it is set
 * (`[]` included — that is "install nothing", said on purpose), else what the
 * lockfile in `dir` says.
 */
export function installFor(
  configured: string[] | undefined,
  dir: string,
  phase: InstallPhase,
): InstallChoice {
  if (configured !== undefined) {
    return {
      argv: [...configured],
      why:
        configured.length > 0
          ? "install in slice.config.ts"
          : "install: [] in slice.config.ts",
    };
  }
  return detectInstall(dir, phase);
}

/** What bun says when a frozen install finds a lockfile that does not match. */
const FROZEN_REFUSAL = "lockfile is frozen";
export const saysLockfileIsStale = (out: string): boolean =>
  out.includes(FROZEN_REFUSAL);

/**
 * For an install that is bun's frozen form, the default's or a configured one:
 * the lockfile it holds `dir` to, and the form that installs what package.json
 * says and writes no lockfile. Null for every other install, and without a
 * lockfile: neither can fail over one of bun's that does not match.
 */
export function frozenBun(
  argv: string[],
  dir: string,
): { lockfile: string; unsaved: string[] } | null {
  const [bin = "", verb = "", ...rest] = argv;
  if (basename(bin) !== "bun") return null;
  const install = verb === "install" || verb === "i";
  if (verb !== "ci" && !(install && rest.includes("--frozen-lockfile"))) {
    return null;
  }
  const lockfile = ["bun.lock", "bun.lockb"].find((f) =>
    existsSync(join(dir, f)),
  );
  if (!lockfile) return null;
  return {
    lockfile,
    unsaved: [
      bin,
      "install",
      ...rest.filter((a) => a !== "--frozen-lockfile"),
      "--no-save",
    ],
  };
}

/**
 * What slice-session.sh exits with when it could not install a new worktree
 * because the lockfile on the base does not match, and still does not on the
 * newest base there is. Written by hand there: change both together.
 */
export const PREP_BASE_STALE = 78;

/** `npm ci`, for a message. */
export const installName = (argv: string[]): string => argv.join(" ");

/**
 * What slice-install-run.ts exits with when the install ran out of time, the
 * code `timeout` uses. Here and not there, because that file runs when loaded.
 */
export const INSTALL_TIMED_OUT = 124;

/** `10 minutes`, for a message. */
export const minutesText = (n: number): string =>
  `${n} minute${n === 1 ? "" : "s"}`;
