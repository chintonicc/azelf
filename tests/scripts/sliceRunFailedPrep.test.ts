import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  fakeSession,
  git,
  makeConsumer,
  runDispatcher,
  startDispatcher,
} from "./fixture";
import { ARGS, WORKS, count, subjects } from "./lockfileFixture";
import { azelfRetry, endAfterEach, sessions } from "./runFixture";

/**
 * A prep that failed was tried again in every round, for as long as the run went on,
 * and took a slot each time: see `prepFailed` in slice-run.ts.
 */
let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

describe("a prep that fails for a reason of the ticket's own", () => {
  // On stdout, as pnpm reports its errors.
  const FAILS =
    'install: ["bash", "-c", "[ -e ../repaired ] || [ ${PWD##*-} != 40 ] || { echo no such package; exit 7; }"],';
  const consumer = () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      agent: ["bash", "-c", WORKS, "agent"],
      configExtra: FAILS,
    });
    return c;
  };

  it("gives its slot to the next ticket in the same round, and is parked after the third", async () => {
    const fx = consumer();
    d = startDispatcher(fx, [...ARGS, "--max", "1", "40", "41"]);

    expect(await d.exited).toBe(1);
    const out = d.output();
    const first = out.slice(0, out.indexOf("[round 1] 1 running"));
    expect(first, out).toContain(
      "! #40 failed to prep — skipping this round (start 1 of 3 before it is parked)",
    );
    expect(first).toContain("[round 1] starting #41 next");
    expect(first).toContain("started #41");
    expect(count(out, "prepping #40")).toBe(3);
    expect(out).toContain(
      `✗ #40 is not started again — no session came up in 3 starts in a row: the last prep failed with exit code 1. Start it by hand to see all of it: cd ${fx.main} && ${fx.main}/scripts/slice-session.sh 40 --self-land\n`,
    );
    expect(out).toMatch(
      /is not started again[^\n]*\n(?: {7}[^\n]*\n)* {7}no such package\n {7}error: 'bash -c [^\n]*' failed in the new worktree\.\n {5}parked — started again with: azelf retry 40\n/,
    );
    expect(subjects(fx)).toContain("feat: 41");
    expect(existsSync(fx.wt(40))).toBe(false);
    expect(git(fx.main, "branch", "--list", "ticket/40")).toBe("");
    expect(existsSync(join(fx.main, ".git", "azelf-prep-40"))).toBe(false);
  });

  it("gives its turn to the next ticket of the exclusiveLockLabel group too", () => {
    const fx = makeConsumer({
      remote: true,
      agent: ["true"],
      lockPaths: ["migrations"],
      configExtra: `${FAILS} exclusiveLockLabel: "db",`,
    });
    fx.setTicket("40", { labels: ["db"] });
    fx.setTicket("41", { labels: ["db"] });
    fx.setTicket("42", { labels: ["db"] });
    const r = runDispatcher(fx, [
      "--once",
      "-y",
      "--max",
      "2",
      "40",
      "41",
      "42",
    ]);

    expect(r.out).toContain("#40 failed to prep");
    expect(r.out).toContain("prepping #41");
    // The group's one slot is #41's now.
    expect(r.out).not.toContain("prepping #42");
  });

  it("starts again after azelf retry, which it has no worktree for", async () => {
    const fx = consumer();
    expect(azelfRetry(fx, "40").code).toBe(1);
    git(fx.main, "worktree", "add", "-q", fx.wt(41), "-b", "ticket/41");
    // Keeps the run going while #40 is parked.
    sessions.push(fakeSession(fx, 41));
    d = startDispatcher(fx, [...ARGS, "--max", "2", "40", "41"]);
    await d.until("#40 is not started again");

    writeFileSync(join(fx.root, "repaired"), "");
    expect(azelfRetry(fx, "40").code).toBe(0);
    await d.until("#40: retry requested — taking it up again.");
    await d.until("1 open — ");
    expect(subjects(fx)).toContain("feat: 40");
  });

  it("does not count while the tracker cannot be read", async () => {
    const fx = consumer();
    d = startDispatcher(fx, [...ARGS, "40"]);
    await d.until("start 1 of 3");
    fx.trackerDown(true);
    await d.until("couldn't read #40");
    const before = count(d.output(), "failed to prep");
    await d.until(new RegExp(`(failed to prep[\\s\\S]*){${before + 4}}`));
    expect(d.output()).not.toContain("is not started again");

    fx.trackerDown(false);
    await d.until("✗ #40 is not started again");
    expect(await d.exited).toBe(1);
  });

  it("gives its slot to a ticket the tracker does answer for", async () => {
    const fx = consumer();
    fx.setTicket("41", { blockedBy: ["42"] });
    d = startDispatcher(fx, [...ARGS, "--max", "1", "40", "41"]);
    await d.until("start 1 of 3");
    fx.trackerDown("40");
    await d.until("couldn't read #40");
    fx.setTicket("42", { state: "closed" });
    await d.until("started #41");

    expect(d.output()).toMatch(
      /#40 failed to prep — skipping this round\n\[round \d+\] starting #41 next\n/,
    );
    expect(d.output()).not.toContain("is not started again");
  });

  // The record of the session before said that it came up. Read after the park, it
  // took the ticket up again, and the run went on for good.
  it("stays parked in a worktree whose earlier session came up", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      agent: ["bash", "-c", "touch ../broken", "agent"],
      configExtra:
        'install: ["bash", "-c", "[ ! -e ../broken ] || { echo no such package; exit 7; }"],',
    });
    d = startDispatcher(c, [...ARGS, "40"]);
    await d.until("✗ #40 is not started again");
    await d.until("nothing can advance — every open slice is parked.");

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(count(out, "started #40")).toBe(1);
    expect(count(out, "failed to prep")).toBe(3);
    expect(out).not.toContain("its session came up");
    expect(existsSync(c.wt(40))).toBe(true);
  });
});
