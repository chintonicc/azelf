import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AZELF,
  type Consumer,
  type Dispatcher,
  asleepSession,
  commitIn,
  fakeSession,
  git,
  makeConsumer,
  ownedBy,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import {
  claimOf,
  endAfterEach,
  holdClaim,
  moreRounds,
  sessions,
} from "./runFixture";

/**
 * Who goes first: a free slot, the claim on a ticket, and the land reservation.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * Who gets a free slot. A done slice whose agent stays at its prompt used to
 * keep one, because its slice-session.sh looks like a start on its way, and a
 * new ticket earlier in the plan went before a slice that was sent back.
 */
describe("the slots", () => {
  const ONE_SLOT = ["--auto", "-y", "--no-review", "--max", "1"];
  const POLL = ["--interval", "0.5", "40", "41"];
  /** An agent at its prompt after its turn. The fixture ends it. */
  const IDLE = "while :; do sleep 0.2; done";
  /** Red once main's b.txt is under #41's a.txt, until its next session. */
  const RED_AFTER_REBASE = [
    "bash",
    "-c",
    "if [ -f a.txt ] && [ -f b.txt ] && [ ! -f more.txt ]; then exit 1; fi",
  ];
  const MORE =
    'echo more > more.txt; git add more.txt; git commit -qm "fix: more"; ./scripts/slice-done.sh';
  const firstStart = (out: string) => out.match(/starting (#\d+.*)/)?.[1];

  it("a done slice whose agent is still open gives its slot back, and the run ends when its land parked", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      gate: ["bash", "-c", "[ ! -f a40.txt ]"],
      agent: [
        "bash",
        "-c",
        `n=\${PWD##*-}; echo a > a$n.txt; git add a$n.txt; git commit -qm "feat: $n"; ./scripts/slice-done.sh; ${IDLE}`,
        "agent",
      ],
    });
    const fx = c;
    d = startDispatcher(fx, [...ONE_SLOT, ...POLL]);
    await d.until("#40 did not land — the gates are red");
    await d.until("starting #41");
    await d.until("nothing can advance — every open slice is parked.");

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain("── parked (1) ──");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: 41");
    // The agent #40 left at its prompt is still there: it was not what ended.
    const pid = readFileSync(join(fx.wt(40), ".slice-ready-to-land"), "utf8")
      .split("\n")[0]
      ?.trim();
    expect(() => process.kill(Number(pid), 0)).not.toThrow();
  });

  it("a session that is still starting keeps its slot", () => {
    c = makeConsumer({ worktrees: [40], remote: true });
    asleepSession(c, 40, c.main);

    const r = runDispatcher(c, [...ONE_SLOT, "--once", "40", "41"]);

    expect(r.out).toContain("--once: stopping here.");
    expect(r.out).not.toContain("starting #");
  });

  it("a slice sent back with the DB lock starts before a new ticket that is earlier in the plan", async () => {
    c = makeConsumer({
      worktrees: [41],
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      lockPaths: ["db"],
      gate: RED_AFTER_REBASE,
      agent: [
        "bash",
        "-c",
        `if [ "\${PWD##*-}" = 40 ]; then ./scripts/db-lock.sh claim || ${IDLE}; echo x > x.txt; git add x.txt; git commit -qm "feat: x"; ./scripts/slice-done.sh; exit 0; fi; ${MORE}`,
        "agent",
      ],
    });
    const fx = c;
    sh(fx.wt(41), "./scripts/db-lock.sh claim");
    writeFileSync(join(fx.wt(41), "db", "1.sql"), "select 1;\n");
    git(fx.wt(41), "add", "db/1.sql");
    commitIn(fx.wt(41), "a.txt", "a\n", "feat: a");
    sh(fx.wt(41), "./scripts/slice-done.sh");
    commitIn(fx.main, "b.txt", "b\n", "feat: b");

    d = startDispatcher(fx, [...ONE_SLOT, ...POLL]);
    await d.until(/starting #\d+/);
    expect(d.output()).toContain("#41 goes back to a session, once");
    expect(firstStart(d.output())).toBe("#41");
    await d.until("plan complete");
    expect(await d.exited).toBe(0);
  });

  it("a new ticket held for disk space takes no slot from a slice sent back", () => {
    c = makeConsumer({
      worktrees: [41],
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      configExtra: "minFreeDiskGb: 1e9,",
      gate: RED_AFTER_REBASE,
      agent: ["bash", "-c", MORE, "agent"],
    });
    commitIn(c.wt(41), "a.txt", "a\n", "feat: a");
    sh(c.wt(41), "./scripts/slice-done.sh");
    commitIn(c.main, "b.txt", "b\n", "feat: b");

    const r = runDispatcher(c, [...ONE_SLOT, ...POLL]);

    expect(firstStart(r.out), r.ending).toBe("#41");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("fix: more");
    // Then the disk is all that is left, and only #40 waits for it.
    expect(r.out).toContain(
      "nothing is running or left to land, and #40 cannot start",
    );
    expect(r.code).toBe(1);
  });
});

/**
 * A session that finishes in the middle of a round, after the round has looked for
 * lands. Its slot went to the next ticket that could start, ahead of the one that
 * the finished slice blocks. Here it finishes while #40's land is at its gate, so
 * it is always in between.
 */
describe("the slot of a slice that finishes in the middle of a round", () => {
  const GATE = "until [ -e ../gate-go ]; do sleep 0.1; done";
  /** #43 waits for #42, and stands before the tickets that wait for nothing. */
  const IDS = ["40", "42", "43", "44", "45"];
  const started = (run: Dispatcher) =>
    [...run.output().matchAll(/^ {2}prepping #(\d+)/gm)].map((m) => m[1]);

  /**
   * Starts a run with `args`, and finishes #42 inside its first round. The wait
   * between two rounds is ten minutes, so a second one here came without it.
   */
  const finishInRound1 = async (args: string[]): Promise<Dispatcher> => {
    const fx = makeConsumer({
      worktrees: [40, 42],
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      gate: ["bash", "-c", GATE],
      agent: ["bash", "-c", "while :; do sleep 0.2; done", "agent"],
    });
    c = fx;
    for (const id of IDS) fx.setTicket(id, {});
    fx.setTicket("43", { blockedBy: ["42"] });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const session = fakeSession(fx, 42);
    sessions.push(session);
    const run = startDispatcher(fx, [
      ...["-y", "--no-review", "--interval", "600"],
      ...[...args, ...IDS],
    ]);
    d = run;
    await run.until("[round 1] 1 marked done — landing one");
    commitIn(fx.wt(42), "b.txt", "b\n", "feat: b");
    sh(fx.wt(42), "./scripts/slice-done.sh");
    await session.stop();
    writeFileSync(join(fx.root, "gate-go"), "");
    return run;
  };

  it("waits for its land, which comes at once, and goes to the ticket it blocked", async () => {
    const run = await finishInRound1(["--auto", "--max", "1"]);
    await run.until(/^ {2}prepping #\d+/m);

    expect(started(run)).toEqual(["43"]);
    expect(run.output()).toMatch(
      /\[round 2\] 1 marked done — landing one[\s\S]*\[round 2\] starting #43\n/,
    );
  });

  it("is the only one that waits: a slot that was free before is filled in the same round", async () => {
    const run = await finishInRound1(["--auto", "--max", "2"]);
    await run.until("[round 2] starting");
    await run.until(/\[round 2\] \d+ running/);

    expect(run.output()).toContain("[round 1] starting #44\n");
    expect(started(run)).toEqual(["44", "43"]);
  });

  it("is given away at once without --auto, as before", async () => {
    const run = await finishInRound1(["--max", "1"]);
    await run.until(/\[round 1\] \d+ running/);

    expect(started(run)).toEqual(["44"]);
  });
});

/**
 * One dispatcher per ticket: a second run over a ticket another running
 * dispatcher holds refuses before `proceed?`, and names that run.
 */
describe("one dispatcher per ticket", () => {
  /** ticket/40, marked done, ready to land. */
  const doneSlice = () => {
    const fx = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return fx;
  };

  it("refuses a run over a held ticket, names the holder and the rest, and preps nothing", () => {
    c = makeConsumer({ agent: ["true"] });
    holdClaim(c, "41", process.pid, "azelf run -y --auto 41 42");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "40", "41"]);

    expect(r.code).toBe(1);
    expect(r.out).toMatch(
      new RegExp(
        `✗ #41 is already being dispatched by another run \\(pid ${process.pid}, since \\d\\d:\\d\\d\\): azelf run -y --auto 41 42`,
      ),
    );
    expect(r.out).toContain(
      "Two dispatchers on one ticket race each other's rebases, sessions and lands. Stop that one first, or run the rest on their own:\n\n    ./scripts/azelf run --auto -y 40\n",
    );
    expect(r.out).not.toContain("prepping");
    expect(existsSync(c.wt(40))).toBe(false);
    expect(existsSync(claimOf(c, "40"))).toBe(false);
    expect(readFileSync(join(claimOf(c, "41"), "owner"), "utf8")).toContain(
      `pid=${process.pid}\n`,
    );
  });

  it("gives no command when every ticket is held", () => {
    c = makeConsumer({ agent: ["true"] });
    holdClaim(c, "40", process.pid, "azelf run 40");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "40"]);

    expect(r.code).toBe(1);
    expect(r.out).toContain("sessions and lands. Stop that one first.\n");
    expect(r.out).not.toContain("./scripts/azelf run");
  });

  it("runs beside a dispatcher holding other tickets, and lets its own go", () => {
    c = doneSlice();
    holdClaim(c, "41", process.pid, "azelf run 41");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.code).toBe(0);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
    expect(existsSync(claimOf(c, "40"))).toBe(false);
    expect(existsSync(claimOf(c, "41"))).toBe(true);
  });

  it("takes over a claim left by a dispatcher that is no longer running", () => {
    c = doneSlice();
    const dead = spawnSync("true").pid;
    holdClaim(c, "40", dead, "azelf run 40");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(
      `took over #40 from a dispatcher that is no longer running (pid ${dead})`,
    );
    expect(r.code).toBe(0);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("only reports the holder under --plan, and takes nothing", () => {
    c = makeConsumer({});
    holdClaim(c, "41", process.pid, "azelf run 41");

    const r = runDispatcher(c, ["--plan", "40", "41"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain("⚠ #41 is already being dispatched by another run");
    expect(r.out).toContain(
      "A dispatch of this plan stops there until that run ends.",
    );
    expect(existsSync(claimOf(c, "40"))).toBe(false);
  });
});

/**
 * One slice at a time goes from rebase to land, across runs. Under the old rule
 * each land threw away another run's rebase, gates and review.
 */
describe("the land reservation", () => {
  const LOCK = join(AZELF, "scripts", "slice-lock.ts");
  const dirOf = (fx: Consumer) =>
    spawnSync("bun", [LOCK, "next-land-dir", fx.main], {
      encoding: "utf8",
      env: process.env,
    }).stdout.trim();
  const WAITS = "#40 waits for #99's land (another run, pid";
  /** Another run on its way: a live process holding the reservation. */
  const holdFor = (fx: Consumer) => {
    const other = ownedBy(fx, spawn("sleep", ["120"], { stdio: "ignore" }));
    const r = spawnSync(
      "bun",
      [
        LOCK,
        "acquire",
        dirOf(fx),
        "--pid",
        String(other.pid),
        "--label",
        "#99",
        "--what",
        "land",
      ],
      { encoding: "utf8", env: process.env },
    );
    expect(r.status, r.stderr).toBe(0);
    return other;
  };

  it("held by another run: nothing is gated, the run goes on, and it lands when that one ends", async () => {
    const fx = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      gate: ["bash", "-c", "echo gate >> ../gates"],
    });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    sessions.push(fakeSession(fx, 41));
    const other = holdFor(fx);
    try {
      d = startDispatcher(fx, ["--auto", "-y", "--interval", "1", "40", "41"]);
      await d.until(WAITS);
      await moreRounds(d, 2);
      expect(d.output().split(WAITS).length - 1).toBe(1);
      expect(existsSync(join(fx.root, "gates"))).toBe(false);
      expect(git(fx.main, "log", "-1", "--format=%s")).toBe("init");
    } finally {
      other.kill("SIGKILL");
    }
    await d.until("took over the land reservation from #99");
    await d.until("1 running · 0 blocked · 1 open —");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");
    expect(existsSync(dirOf(fx))).toBe(false);
  });

  it("two real runs on two slices run the gates twice, not three times", async () => {
    const fx = makeConsumer({
      worktrees: [40, 42],
      remote: true,
      gate: ["bash", "-c", "sleep 1; echo gate >> ../gates"],
    });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    commitIn(fx.wt(42), "b.txt", "b\n", "feat: b");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    sh(fx.wt(42), "./scripts/slice-done.sh");

    const args = ["--auto", "--no-review", "-y", "--interval", "1"];
    const a = startDispatcher(fx, [...args, "40"]);
    const b = startDispatcher(fx, [...args, "42"]);
    const [codeA, codeB] = await Promise.all([a.exited, b.exited]);

    expect(codeA, a.output()).toBe(0);
    expect(codeB, b.output()).toBe(0);
    expect(
      readFileSync(join(fx.root, "gates"), "utf8").trim().split("\n").length,
    ).toBe(2);
    expect(`${a.output()}${b.output()}`).not.toContain("rebasing again");
    expect(git(fx.main, "log", "--format=%s", "-2").split("\n").sort()).toEqual(
      ["feat: a", "feat: b"],
    );
    expect(existsSync(dirOf(fx))).toBe(false);
  });

  it("is given back after a park", () => {
    const fx = makeConsumer({ worktrees: [40], remote: true, gate: ["false"] });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(fx, [
      "--auto",
      "--once",
      "-y",
      "--no-review",
      "40",
    ]);

    expect(r.out).toContain("did not land");
    expect(existsSync(dirOf(fx))).toBe(false);
  });
});
