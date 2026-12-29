import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Dispatcher,
  fakeSession,
  git,
  sh,
  startDispatcher,
} from "./fixture";
import {
  ARGS,
  FROZEN,
  HELD,
  WORKS,
  breakBase,
  count,
  finished,
  locked,
  push,
  subjects,
} from "./lockfileFixture";
import { endAfterEach, sessions } from "./runFixture";

/** The base has it all the same: see `baseStale` in slice-run.ts. */
let d: Dispatcher | undefined;
endAfterEach(() => {
  d = undefined;
});

describe("a base whose lockfile does not match", () => {
  it.each([
    ["bun.lock", ""],
    ["bun.lockb", ""],
    ["bun.lock", FROZEN],
  ])(
    "holds what is new, lands what has a worktree, and ends the run with the reason, %s %s",
    async (lock, configExtra) => {
      const fx = locked(WORKS, { lock, configExtra });
      // One from before the base broke, which its land has to install again, and
      // one whose session is still to be started.
      finished(fx, 40);
      breakBase(fx);
      git(fx.main, "worktree", "add", "-q", fx.wt(41), "-b", "ticket/41");
      const lockBefore = readFileSync(join(fx.main, lock));
      d = startDispatcher(fx, [...ARGS, "--max", "2", "40", "41", "42", "43"]);

      expect(await d.exited).toBe(1);
      const out = d.output();
      expect(count(out, HELD(lock)), out).toBe(1);
      expect(count(out, "prepping #42")).toBe(1);
      expect(out).not.toContain("prepping #43");
      expect(out).not.toContain("before it is parked");
      expect(out).toContain(
        `nothing can advance — nothing is running or left to land, and #42, #43 cannot start: ${lock} does not match package.json on main. Repair it first: run 'bun install' on main and commit ${lock}. Then run again:\n\n    ./scripts/azelf run --auto -y --no-review --interval 0.5 --max 2 42 43\n`,
      );
      expect(subjects(fx)).toEqual(
        expect.arrayContaining(["feat: 40", "feat: 41"]),
      );
      expect(readFileSync(join(fx.main, lock)).equals(lockBefore)).toBe(true);
      // The land of the one and the start of the other, both without the lockfile.
      expect(
        count(out, "installing with bun install --no-save"),
      ).toBeGreaterThan(0);
      expect(count(out, "running 'bun install --no-save'")).toBe(1);
      expect(existsSync(fx.wt(42))).toBe(false);
      expect(git(fx.main, "branch", "--list", "ticket/42")).toBe("");
    },
  );

  it.each([[""], [FROZEN]])(
    "starts the tickets once it is repaired during the run, %s",
    async (configExtra) => {
      const fx = locked(WORKS, { configExtra });
      breakBase(fx);
      git(fx.main, "worktree", "add", "-q", fx.wt(40), "-b", "ticket/40");
      // Keeps the run going.
      sessions.push(fakeSession(fx, 40));
      d = startDispatcher(fx, [...ARGS, "--max", "3", "40", "41", "42"]);
      await d.until(HELD());
      const rounds = Number(
        d.output().match(/\[round (\d+)\](?!.*\[round)/s)?.[1],
      );
      await d.until(`[round ${rounds + 1}]`);

      // A commit that changes neither file says nothing new.
      writeFileSync(join(fx.main, "other.txt"), "x\n");
      push(fx, "chore: other");
      await d.until(`[round ${rounds + 4}]`);
      expect(count(d.output(), "does not match package.json on main")).toBe(1);

      sh(fx.main, "bun install");
      push(fx, "chore: the lockfile");
      await d.until(
        "package.json or bun.lock changed on main — trying to start slices again.",
      );
      await d.until("1 open — ");
      expect(subjects(fx)).toEqual(
        expect.arrayContaining(["feat: 41", "feat: 42"]),
      );
    },
  );

  it("does not hold the others for a branch from before the repair, which is parked", async () => {
    const fx = locked(WORKS);
    breakBase(fx);
    git(fx.main, "branch", "ticket/40");
    sh(fx.main, "bun install");
    push(fx, "chore: the lockfile");
    d = startDispatcher(fx, [...ARGS, "--max", "1", "40", "41"]);

    expect(await d.exited).toBe(1);
    expect(d.output()).not.toContain("starting nothing new");
    expect(d.output()).toContain("rebase ticket/40 onto it");
    expect(d.output()).toContain("✗ #40 is not started again");
    expect(subjects(fx)).toContain("feat: 41");
    // It was there before the prep.
    expect(git(fx.main, "branch", "--list", "ticket/40")).toContain("40");
  });
});
