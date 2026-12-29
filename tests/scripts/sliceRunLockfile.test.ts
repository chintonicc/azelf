import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  git,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import {
  ARGS,
  DONE,
  FROZEN,
  WORKS,
  count,
  finished,
  locked,
  pkg,
  push,
  subjects,
} from "./lockfileFixture";
import { endAfterEach } from "./runFixture";

/** The land finds it: see `lockfileRed` in slice-run.ts. */
let d: Dispatcher | undefined;
endAfterEach(() => {
  d = undefined;
});

describe("a slice that changed package.json and not the lockfile", () => {
  const REMOVES = (lock: string) =>
    `if [ "\${PWD##*-}" != 40 ]; then ${WORKS}; exit; fi
if [ -e .slice-reviews/last-block.md ]; then
  cp .slice-reviews/last-block.md ../finding
  bun install; git add ${lock}; git commit -qm "chore: the lockfile"; ${DONE}
else
  cp ../without-two package.json; git commit -qam "feat: 40"; ${DONE}
fi`;

  it.each(["bun.lock", "bun.lockb"])(
    "goes back to a session with what bun said, and the others land, %s",
    async (lock) => {
      const fx = locked(REMOVES(lock), { lock });
      writeFileSync(join(fx.root, "without-two"), pkg("one"));
      d = startDispatcher(fx, [...ARGS, "--max", "1", "40", "41", "42"]);
      await d.until("plan complete");

      expect(await d.exited).toBe(0);
      const out = d.output();
      expect(out).toContain(
        `✗ #40 not landed — ${lock} does not match package.json — run 'bun install' in the slice's worktree and commit ${lock}`,
      );
      expect(count(out, "↩ #40 goes back to a session, once")).toBe(1);
      expect(out).not.toContain("failed to prep");
      const finding = readFileSync(join(fx.root, "finding"), "utf8");
      expect(finding).toMatch(/^# Red gates — #40/);
      expect(finding).toContain("lockfile is frozen");
      expect(finding).toContain(`run 'bun install'`);
      expect(subjects(fx)).toEqual(
        expect.arrayContaining(["feat: 40", "feat: 41", "feat: 42"]),
      );
      sh(fx.main, "bun install --frozen-lockfile --dry-run");
    },
  );

  it("is parked when its session did not repair it, and nothing of it lands", async () => {
    const fx = locked(
      `if [ -e .slice-reviews/last-block.md ]; then git checkout -q bun.lock; echo x > x; git add x; git commit -qm x; ${DONE}
else cp ../without-two package.json; git commit -qam "feat: 40"; ${DONE}; fi`,
    );
    writeFileSync(join(fx.root, "without-two"), pkg("one"));
    d = startDispatcher(fx, [...ARGS, "40"]);

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain(
      "#40 is not sent back to a session — it was sent back for its lockfile once already",
    );
    expect(d.output()).toContain("sent back to a session with: azelf relaunch");
    expect(subjects(fx)).not.toContain("feat: 40");
  });

  it("is parked without --auto", () => {
    const fx = locked("true");
    finished(fx, 40, "package.json", pkg("one"));
    const r = runDispatcher(fx, ["-y", "--no-review", "--once", "40"]);

    expect(r.out).toContain("✗ #40 not landed — bun.lock does not match");
    expect(r.out).not.toContain("goes back to a session");
    expect(r.out).toContain("── parked (1) ──");
    expect(subjects(fx)).not.toContain("feat: 40");
  });

  const gates = (fx: Consumer, ...more: string[]) =>
    runDispatcher(fx, ["--gates", ...more, "40"]);

  it("is red in the session's own gate run too", () => {
    const fx = locked("true", { gate: ["echo", "the suite"] });
    finished(fx, 40, "package.json", pkg("one"));

    const r = gates(fx);
    expect(r.code).toBe(1);
    expect(r.out).toContain("bun.lock does not match package.json — run");
    expect(r.out).not.toContain("running 1 gate(s)");
    const all = gates(fx, "--keep-going");
    expect(all.code).toBe(1);
    expect(all.out).toContain("running 1 gate(s)");
    // The check wrote nothing.
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");

    sh(fx.wt(40), "bun install && git commit -qam lockfile");
    expect(gates(fx).code).toBe(0);
  });

  it("is not looked at with an install of the config's own, or without a lockfile of bun's", () => {
    const own = locked("true", { configExtra: FROZEN });
    finished(own, 40, "package.json", pkg("one"));
    expect(gates(own).code).toBe(0);

    const npm = locked("true");
    git(npm.main, "mv", "bun.lock", "package-lock.json");
    push(npm, "chore: npm");
    finished(npm, 40, "package.json", pkg("one"));
    expect(gates(npm).code).toBe(0);
  });
});
