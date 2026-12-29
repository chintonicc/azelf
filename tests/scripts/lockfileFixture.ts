import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { type Consumer, commitIn, git, makeConsumer, sh } from "./fixture";

/**
 * What the tests of a lockfile that does not match package.json share. On
 * 2026-12-29 a slice took a dependency out and ran no install: its gates were
 * green, it landed, and no worktree could be cut from the base any more. Every
 * ticket left failed its prep in every round, and the run never ended.
 *
 * `file:` dependencies, so no network.
 */

export const ARGS = ["--auto", "-y", "--no-review", "--interval", "0.5"];
export const FROZEN = 'install: ["bun", "install", "--frozen-lockfile"],';
export const DONE = "./scripts/slice-done.sh";
export const WORKS = `n=\${PWD##*-}; echo a > a$n.txt; git add a$n.txt; git commit -qm "feat: $n"; ${DONE}`;

export const pkg = (...deps: string[]) =>
  `${JSON.stringify({
    name: "fx",
    dependencies: Object.fromEntries(deps.map((x) => [x, `file:./${x}`])),
  })}\n`;

export const push = (fx: Consumer, message: string) => {
  git(fx.main, "add", "-A");
  git(fx.main, "commit", "-qm", message);
  git(fx.main, "push", "-q", "origin", "main");
};

/** A pushed base with two dependencies in its package.json and its lockfile. */
export function locked(
  agent: string,
  opts: { lock?: string; configExtra?: string; gate?: string[] } = {},
): Consumer {
  const lock = opts.lock ?? "bun.lock";
  const fx = makeConsumer({
    remote: true,
    launch: true,
    startingGraceMs: 1_000,
    agent: ["bash", "-c", agent, "agent"],
    configExtra: opts.configExtra,
    gate: opts.gate,
  });
  for (const x of ["one", "two"]) {
    mkdirSync(join(fx.main, x));
    writeFileSync(
      join(fx.main, x, "package.json"),
      `{ "name": "${x}", "version": "1.0.0" }\n`,
    );
  }
  writeFileSync(join(fx.main, "package.json"), pkg("one", "two"));
  appendFileSync(join(fx.main, ".git", "info", "exclude"), "\nnode_modules/\n");
  if (lock === "bun.lockb") {
    writeFileSync(
      join(fx.main, "bunfig.toml"),
      "[install]\nsaveTextLockfile = false\n",
    );
  }
  sh(fx.main, "bun install");
  expect(existsSync(join(fx.main, lock))).toBe(true);
  push(fx, "chore: two dependencies and their lockfile");
  return fx;
}

/** A worktree with one finished commit, as its session left it. */
export function finished(
  fx: Consumer,
  n: number,
  file = `a${n}.txt`,
  text = "a\n",
) {
  git(fx.main, "worktree", "add", "-q", fx.wt(n), "-b", `ticket/${n}`);
  commitIn(fx.wt(n), file, text, `feat: ${n}`);
  sh(fx.wt(n), DONE);
}

export const breakBase = (fx: Consumer) => {
  writeFileSync(join(fx.main, "package.json"), pkg("one"));
  push(fx, "chore: a dependency goes, without the lockfile");
};

export const subjects = (fx: Consumer) =>
  git(fx.main, "log", "--format=%s").split("\n");
export const count = (out: string, text: string) => out.split(text).length - 1;
export const HELD = (lock = "bun.lock") =>
  `${lock} does not match package.json on main — starting nothing new until that is repaired: run 'bun install' on main and commit ${lock}. Slices that have a worktree go on and land.`;
