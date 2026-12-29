import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { azelfCli, commitIn, fakeSession, git, sh } from "./fixture";
import { azelfRetry, endAfterEach, moreRounds, sessions } from "./runFixture";
import {
  WORKS,
  breakLaunches,
  count,
  done,
  landed,
  make,
  start,
} from "./stuckFixture";

/**
 * What a parked ticket may not do to the rest of the run: keep it going without
 * end, or keep a slot it does nothing with.
 */

endAfterEach(() => {});

/** An agent at its prompt after its turn. The fixture ends it. */
const IDLE = "while :; do sleep 0.2; done";
const BEHIND_PARKED =
  "nothing can advance — every ticket left is parked, or waits for one that is.";

describe("a run with nothing left but parked tickets and what they block", () => {
  it("ends, however deep, and says what each parked ticket blocks", async () => {
    const fx = make({ worktrees: [40], gate: ["false"] });
    done(fx, 40);
    fx.setTicket("41", { blockedBy: ["40"] });
    fx.setTicket("42", { blockedBy: ["41"] });
    const d = start(fx, ["40", "41", "42"]);

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(out).toContain(BEHIND_PARKED);
    expect(out).toMatch(
      /── parked \(1\) ─+\n {2}#40 {2}the gates are red[^\n]*\n[^─]*\n {5}blocks #41, #42\n/,
    );
    expect(out).toMatch(
      /To pick the run up again:\n\n {4}\S+ run .* 40 41 42\n/,
    );
  });

  it("ends for a ticket that never started too", async () => {
    const fx = make({
      configExtra: 'install: ["bash", "-c", "[ ${PWD##*-} != 40 ] || exit 7"],',
    });
    fx.setTicket("41", { blockedBy: ["40"] });
    const d = start(fx, ["40", "41"]);

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain("#40 is not started again");
    expect(d.output()).toContain(BEHIND_PARKED);
    expect(d.output()).toContain("\n     blocks #41\n");
  });

  it("goes on while a land can still free the parked one", async () => {
    // #40 is red until #43 has landed, which is what moves main.
    const fx = make({
      worktrees: [40, 43],
      gate: ["bash", "-c", "[ ! -e a40.txt ] || [ -e a43.txt ]"],
    });
    done(fx, 40);
    fx.setTicket("41", { blockedBy: ["40"] });
    const session = fakeSession(fx, 43);
    sessions.push(session);
    const d = start(fx, ["40", "41", "43"]);
    await d.until("#40 did not land — the gates are red");
    await moreRounds(d, 3);
    done(fx, 43);
    await session.stop();

    expect(await d.exited).toBe(0);
    expect(d.output()).toContain("main moved since #40 was parked — retrying");
    expect(d.output()).not.toContain("nothing can advance");
    expect(landed(fx)).toEqual(["feat: 40", "feat: 41", "feat: 43"]);
  });

  it("ends when a person's ticket or a paused one holds others beside it", async () => {
    const fx = make({
      worktrees: [40],
      gate: ["false"],
      configExtra: 'humanLabel: "human",',
    });
    done(fx, 40);
    fx.setTicket("41", { blockedBy: ["40"] });
    fx.setTicket("99", { labels: ["human"] });
    const d = start(fx, ["40", "41", "99"]);
    expect(await d.exited).toBe(1);
    expect(d.output()).toContain("what is left waits on a human:\n    #99");
    expect(d.output()).toContain("\n     blocks #41\n");

    const paused = make({ worktrees: [40, 42], gate: ["false"] });
    paused.setTicket("41", { blockedBy: ["40"] });
    paused.setTicket("43", {});
    done(paused, 40);
    const session = fakeSession(paused, 42);
    const d2 = start(paused, ["--max", "1", "40", "41", "42", "43"]);
    await d2.until("[round 1] 1 running");
    paused.setTicket("43", { ready: false });
    await d2.until("#43 is paused");
    paused.setTicket("42", { state: "closed" });
    await session.stop();
    expect(await d2.exited).toBe(1);
    expect(d2.output()).toContain(
      "nothing can advance — every ticket left is paused, or is parked, or waits for one that is.",
    );
  });
});

describe("a parked ticket of the exclusiveLockLabel group", () => {
  const labelled = (opts: Parameters<typeof make>[0] = {}) => {
    const fx = make({
      lockPaths: ["db"],
      configExtra: 'exclusiveLockLabel: "db",',
      ...opts,
    });
    for (const id of ["40", "41"]) fx.setTicket(id, { labels: ["db"] });
    return fx;
  };

  it("leaves the slot to the next one, and does not take it back while that one works", async () => {
    const fx = labelled({
      agent: [
        "bash",
        "-c",
        `[ \${PWD##*-} = 40 ] || until [ -e ../go ]; do sleep 0.1; done; ${WORKS}`,
        "agent",
      ],
    });
    const repair = breakLaunches(fx, "40");
    const d = start(fx, ["40", "41"]);
    await d.until("#40 is not started again");
    await d.until("starting #41");
    await d.until("1 running · ");

    repair();
    expect(azelfRetry(fx, "40").code).toBe(0);
    await d.until("#40: retry requested — taking it up again.");
    await moreRounds(d, 3);
    // Three starts before the park, and none beside #41.
    expect(count(d, "started #40")).toBe(3);
    writeFileSync(join(fx.root, "go"), "");
    expect(await d.exited).toBe(0);
    expect(landed(fx)).toEqual(["feat: 40", "feat: 41"]);
  });

  it("keeps the slot with a commit in it, and the run ends over that", async () => {
    const fx = labelled({ worktrees: [40] });
    breakLaunches(fx, "40");
    commitIn(fx.wt(40), "half.txt", "half\n", "wip: half");
    writeFileSync(join(fx.wt(40), ".slice-interrupted"), "1\n");
    const d = start(fx, ["40", "41"]);

    expect(await d.exited).toBe(1);
    expect(d.output()).not.toContain("starting #41");
    expect(d.output()).toContain(BEHIND_PARKED);
    expect(d.output()).toContain(
      "\n     has the [db] slot, and #41 waits for it\n",
    );
  });

  /** #40's sessions do `first` and leave, which parks it. */
  const leaves = (first: string) =>
    labelled({
      agent: [
        "bash",
        "-c",
        `[ \${PWD##*-} != 40 ] || { ${first}; exit 0; }; ${WORKS}`,
        "agent",
      ],
    });
  const LEFT =
    "#40 is not started again — its session ended twice in a row without finishing";

  it("leaves the slot to the next one when its sessions left without doing anything", async () => {
    const fx = leaves("true");
    const d = start(fx, ["40", "41"]);

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(out).toContain(LEFT);
    expect(out.indexOf("starting #41"), out).toBeGreaterThan(out.indexOf(LEFT));
    expect(landed(fx)).toEqual(["feat: 41"]);
  });

  it("leaves the slot to the next one when its agent crashed without doing anything", async () => {
    const fx = leaves("kill -KILL $$");
    const d = start(fx, ["40", "41"]);

    expect(await d.exited).toBe(1);
    const out = d.output();
    const parked = out.indexOf(
      "#40 is not started again — its agent crashed 3 times in a row",
    );
    expect(parked, out).toBeGreaterThanOrEqual(0);
    expect(out.indexOf("starting #41"), out).toBeGreaterThan(parked);
    expect(landed(fx)).toEqual(["feat: 41"]);
  });

  it("keeps the slot when its sessions left something uncommitted", async () => {
    const fx = leaves("echo half > half.txt");
    const d = start(fx, ["40", "41"]);

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain(LEFT);
    expect(d.output()).not.toContain("starting #41");
    expect(d.output()).toContain(BEHIND_PARKED);
  });
});

/** #40 holds the DB lock and is parked. #41 was refused it, and waits. */
describe("a slice that waits for a DB lock whose holder is parked", () => {
  const parkedHolder = (after: string) => {
    const fx = make({
      worktrees: [40],
      lockPaths: ["db"],
      gate: ["false"],
      agent: ["bash", "-c", `./scripts/db-lock.sh claim; ${after}`, "agent"],
    });
    sh(fx.wt(40), "./scripts/db-lock.sh claim");
    done(fx, 40);
    return fx;
  };

  it.each([
    ["with its session gone", "exit 0", false],
    ["with its session at its prompt", IDLE, true],
  ])("ends the run, %s", async (_, after, open) => {
    const fx = parkedHolder(after);
    const d = start(fx, ["40", "41"]);

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(count(d, "starting #41")).toBe(1);
    expect(out).toContain(BEHIND_PARKED);
    expect(out).toContain("\n     holds the DB lock, and #41 waits for it\n");
    expect(
      out.includes("still open in their tabs, waiting for the DB lock: #41"),
    ).toBe(open);
    // The lock is the parked slice's until it lands.
    expect(readFileSync(join(fx.lockDir, "owner"), "utf8")).toContain(
      "branch=ticket/40\n",
    );
  });

  it("ends a drain", async () => {
    const fx = parkedHolder(IDLE);
    // Keeps the run going until it drains.
    git(fx.main, "worktree", "add", "-q", fx.wt(43), "-b", "ticket/43");
    const session = fakeSession(fx, 43);
    sessions.push(session);
    const d = start(fx, ["40", "41", "42", "43", "--max", "2"]);
    await d.until("1 waiting for the lock");
    fx.setTicket("42", { state: "closed" });
    expect(azelfCli(fx, "drain").code).toBe(0);
    await d.until("— draining\n");
    await moreRounds(d, 3);
    fx.setTicket("43", { state: "closed" });
    await session.stop();

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain(
      "drained — nothing that has started can go on. #41 has a worktree, but waits for something that does not come in this run.",
    );
  });
});

describe("a draining --parent run whose last slice lands", () => {
  const PARENT = "## Parent\n\n#206\n";

  it("ends as drained and names a child labelled meanwhile", async () => {
    const fx = make({
      worktrees: [40],
      // Labelled while the last slice lands.
      gate: ["bash", "-c", "until [ -e ../gate-go ]; do sleep 0.1; done"],
    });
    fx.setTicket("206", { title: "the wave" });
    fx.setTicket("40", { body: PARENT });
    fx.setTicket("41", { body: PARENT, ready: false });
    done(fx, 40);
    const d = start(fx, ["--parent", "206"]);
    await d.until("1 marked done — landing one");
    expect(azelfCli(fx, "drain").code).toBe(0);
    fx.setTicket("41", { ready: true });
    writeFileSync(join(fx.root, "gate-go"), "");

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(landed(fx)).toEqual(["feat: 40"]);
    expect(out).toContain(
      "#41 is ready under #206 since the run started — not started, because the run drains",
    );
    expect(out).not.toContain("plan complete");
    expect(out).not.toContain("#41 joined");
    expect(out).toContain("drained — nothing that has started can go on.");
    expect(out).toMatch(
      /── not started \(1\) ─+\n {2}#41\n\n {2}To pick the run up again:\n\n {4}\S+ run .*--parent 206\n/,
    );
  });
});
