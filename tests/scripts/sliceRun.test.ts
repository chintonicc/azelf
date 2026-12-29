import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  AZELF,
  type Consumer,
  type Dispatcher,
  PMSET_AC,
  PMSET_BATTERY,
  commitIn,
  fakeSession,
  git,
  heldSpawn,
  makeConsumer,
  ownedBy,
  runDispatcher,
  sh,
  shResult,
  sleepingClock,
  startAzelf,
  startDispatcher,
} from "./fixture";
import { claimOf, endAfterEach, sessions } from "./runFixture";

/**
 * The run itself: it lands what is done, says what it does, and ends or goes on
 * as it should.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

describe("the dispatcher", () => {
  it("lands a slice marked done and closes its ticket", () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain("landing #40");
    expect(r.code).toBe(0);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
    expect(readFileSync(c.closeFile, "utf8")).toContain(
      "40\nLanded on main via slice-land.sh.",
    );
    expect(existsSync(c.wt(40))).toBe(false);
  });

  it("lands a slice that is marked done while it is running", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sessions.push(fakeSession(c, 40));

    d = startDispatcher(c, ["-y", "--interval", "1", "40"]);
    await d.until("[round 1] 1 running");
    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until("plan complete");

    expect(await d.exited).toBe(0);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  /**
   * Without --auto too: the person ran slice-done.sh, so the land ends the agent
   * still sitting at its REPL and the tab can close. The agent here is one
   * `sleep` of a duration unique to the test, the session's only child.
   */
  it("ends the agent of a session that declared done, without --auto too", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    const nap = String(4000 + Math.floor(Math.random() * 5000));
    const script = join(c.root, "slice-session.sh");
    writeFileSync(script, `sleep ${nap}\n`);
    const session = ownedBy(
      c,
      spawn("bash", [script, "40"], { cwd: c.root, stdio: "ignore" }),
    );
    const gone = new Promise((r) => session.on("close", r));
    writeFileSync(join(c.wt(40), ".slice-live"), `${session.pid}\n`);
    sh(c.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain("landing #40");
    expect(r.out).toContain(
      "ended the agent in that tab — the session exits and the tab closes.",
    );
    expect(r.out).not.toContain("Nothing is lost — close that tab.");
    await gone;
    expect(spawnSync("pgrep", ["-f", `sleep ${nap}`]).status).not.toBe(0);
  });
});

describe("the round line", () => {
  it("is printed when its counts change, and otherwise once a heartbeat", async () => {
    // The stop below is a crash to the dispatcher, which relaunches the slice.
    // Its prep fails on the install, so the slice drops to queued: that is the
    // count change. It used to fail by accident, on a `bun install` with no
    // package.json in the fixture.
    c = makeConsumer({ worktrees: [40], configExtra: 'install: ["false"],' });
    const session = fakeSession(c, 40);
    sessions.push(session);
    d = startDispatcher(c, ["-y", "--interval", "1", "40"], {
      env: { SLICE_HEARTBEAT_SECONDS: "6" },
    });
    const RUNNING = "1 running · 0 blocked · 1 open — land one to advance";
    const printedAt = () =>
      [...(d?.output() ?? "").matchAll(/\[round (\d+)\] (.*)/g)]
        .filter((m) => m[2]?.endsWith("land one to advance"))
        .map((m) => [Number(m[1]), m[2]] as const);
    await d.until(`[round 1] ${RUNNING}`);
    await d.until(/\[round \d+\] 1 running[\s\S]*\[round \d+\] 1 running/);

    // Nothing changed in between: the second one is the heartbeat, rounds
    // later, and none of the rounds between said anything.
    const [first, second] = printedAt();
    expect(first?.[0]).toBe(1);
    expect(second?.[1]).toBe(RUNNING);
    expect((second?.[0] ?? 0) - (first?.[0] ?? 0)).toBeGreaterThanOrEqual(3);

    // A change is printed the round it happens, not at the next heartbeat.
    const before = printedAt().length;
    const stoppedAt = Date.now();
    await session.stop();
    await d.until(/0 running[^\n]*land one to advance/);
    expect(Date.now() - stoppedAt).toBeLessThan(3_500);
    expect(printedAt().length).toBe(before + 1);
  });
});

/**
 * The line is counted after the round's land and launches. A ticket that
 * just landed is not open, a slice that is done and waiting its turn is "to
 * land" and not "blocked", and a slice cut on top of a landed one is not
 * reported as editing the same files.
 */
describe("what the run log says after a land", () => {
  it("does not count the landed ticket, and preps the next in one line", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    c.setTicket("40", {});
    c.setTicket("41", { blockedBy: ["40"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");

    d = startDispatcher(c, ["-y", "--interval", "1", "40", "41"]);
    await d.until(
      "[round 1] 1 running · 0 blocked · 1 open — land one to advance",
    );
    expect(d.output()).toContain(`✓ prepped — worktree ready at ${c.wt(41)}\n`);
    expect(d.output()).toContain("fetching origin/main …");
    expect(d.output()).not.toContain("launch it with");
    expect(d.output()).not.toContain("not launched");

    // 41 was cut after 40 landed, so it contains a.txt's commit already.
    commitIn(c.wt(41), "a.txt", "a\nb\n", "feat: more a");
    await d.until(/(\[round \d+\] 1 running[\s\S]*){4}/);
    expect(d.output()).not.toContain("editing the same files");
  });

  it("still warns for a slice that was open when the other landed", async () => {
    c = makeConsumer({ worktrees: [40, 41], remote: true, agent: ["true"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    sessions.push(fakeSession(c, 41));

    d = startDispatcher(c, ["-y", "--interval", "1", "40", "41"]);
    await d.until("[round 1] 1 running · 0 blocked · 1 open");
    // 41 was cut before the land: its branch does not contain 40's commit.
    commitIn(c.wt(41), "a.txt", "b\n", "feat: another a");
    await d.until(/#40✓ #41 {2}a\.txt/);
    expect(d.output()).toContain("✓ = already landed");
    // Both added a.txt with different text: the open one meets a conflict at
    // its rebase, and the report says so — the base stands in for the landed.
    expect(d.output()).toContain("⚠ slices will conflict at the land");
  });

  it("reads a finished slice behind another land as to land, not blocked", () => {
    c = makeConsumer({ worktrees: [40, 41], remote: true });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    commitIn(c.wt(41), "b.txt", "b\n", "feat: b");
    sh(c.wt(40), "./scripts/slice-done.sh");
    sh(c.wt(41), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["-y", "--interval", "1", "40", "41"]);

    expect(r.out).toContain(
      "[round 1] 0 running · 1 to land · 0 blocked · 1 open — land one to advance",
    );
    expect(r.code).toBe(0);
  });
});

/**
 * A land that pushed and was cut off before it finished leaves a record (see
 * slice-land.sh). A failing close stands in for the cut here: it leaves the
 * record, the ticket open, and the worktree and branch gone.
 */
describe("a land interrupted after its push", () => {
  const interrupt = (n: number) => {
    commitIn(c!.wt(n), `${n}.txt`, `${n}\n`, `feat: ${n}`);
    c!.closeFails(true);
    shResult(c!.main, `./scripts/slice-land.sh ${n}`);
    c!.closeFails(false);
    expect(existsSync(join(c!.main, ".git", `azelf-landed-${n}.txt`))).toBe(
      true,
    );
  };

  it("is finished by the run, never prepped again", () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    interrupt(40);

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(
      "#40: its land was interrupted after the push — finishing it …",
    );
    expect(r.out).toContain("✓ finished the land of #40");
    expect(r.out).not.toContain("✓ prepped");
    expect(existsSync(c.wt(40))).toBe(false);
    expect(readFileSync(c.closeFile, "utf8")).toContain("40\nLanded on main");
    expect(existsSync(join(c.main, ".git", "azelf-landed-40.txt"))).toBe(false);
    expect(r.code).toBe(0);
  });

  it("is named, and left alone, when its ticket is not in the run", () => {
    c = makeConsumer({ worktrees: [40, 41], remote: true, agent: ["true"] });
    interrupt(41);
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(
      "#41: its land was interrupted after the push — ./scripts/slice-land.sh 41 finishes it",
    );
    expect(r.out).not.toContain("finishing the land of #41");
    expect(existsSync(join(c.main, ".git", "azelf-landed-41.txt"))).toBe(true);
    expect(readFileSync(c.closeFile, "utf8")).not.toContain("41\n");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  /** Finishing runs the land's last step too, afterLand included. */
  it("stops the run before any other land when its afterLand fails", () => {
    c = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      agent: ["true"],
      configExtra: 'afterLand: ["false"],',
    });
    interrupt(40);
    commitIn(c.wt(41), "b.txt", "b\n", "feat: b");
    sh(c.wt(41), "./scripts/slice-done.sh");

    const r = runDispatcher(c, [
      "--auto",
      "-y",
      "--no-review",
      "--interval",
      "1",
      "40",
      "41",
    ]);

    expect(r.out).toContain("✓ finished the land of #40");
    expect(r.out).toContain(
      "stopping: #40 landed, and afterLand failed after it.",
    );
    expect(r.out).not.toContain("landing #41");
    expect(readFileSync(c.closeFile, "utf8")).toContain("40\nLanded on main");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: 40");
    expect(r.code).toBe(1);
  });
});

/**
 * `azelf run` passes a stop signal on to the dispatcher it started. It used
 * to block in spawnSync: a SIGINT sent to its pid alone ended the wrapper,
 * and slice-run.ts ran on under init, holding its claims, so consumer-b's
 * restart of its backend dispatcher was refused as "already being dispatched
 * by another run".
 */
describe("the wrapper passes signals on", () => {
  const waiting = () => {
    const fx = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sessions.push(fakeSession(fx, 40));
    sh(fx.wt(40), "./scripts/slice-finished.sh -m 'Built a.txt.'");
    return fx;
  };

  for (const [sig, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    it(`stops the dispatcher on a ${sig} to the wrapper alone, which exits with its code`, async () => {
      c = waiting();
      d = startAzelf(c, ["run", "-y", "--interval", "30", "40"]);
      await d.until("1 waiting for you");
      expect(existsSync(claimOf(c, "40"))).toBe(true);

      process.kill(d.pid, sig);
      expect(await d.exited).toBe(code);

      expect(d.output()).toContain(
        `${sig} — stopping after this round. Sessions keep running in their tabs.`,
      );
      // The normal ending, and the claim released with it: the wrapper
      // exits only once the dispatcher has.
      expect(d.output()).toContain("── waiting for you (1)");
      expect(existsSync(claimOf(c, "40"))).toBe(false);
    });
  }

  /**
   * Ctrl-C signals the whole foreground group: the dispatcher gets the
   * terminal's SIGINT, and the wrapper's forwarded copy a moment later. A
   * second signal quits at once, with no ending and no resume command, and
   * the copy must not be taken for one. The gate here ignores SIGINT and goes
   * on, as a long suite that traps it would, so both copies arrive while the
   * dispatcher is busy.
   */
  it("stops after the round under Ctrl-C, though the dispatcher gets SIGINT twice", async () => {
    const started = join(tmpdir(), `azelf-gate-${process.pid}-${Date.now()}`);
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      gate: ["bash", "-c", `trap '' INT; touch ${started}; sleep 2`],
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");

    d = startAzelf(c, ["run", "-y", "--no-review", "--interval", "30", "40"], {
      group: true,
    });
    const deadline = Date.now() + WAIT_LIMIT_MS;
    while (!existsSync(started) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    rmSync(started, { force: true });

    process.kill(-d.pid, "SIGINT");
    expect(await d.exited).toBe(130);

    expect(d.output()).toContain("SIGINT — stopping after this round.");
    expect(d.output()).toContain("To pick the run up again:");
    expect(existsSync(claimOf(c, "40"))).toBe(false);
  });

  /**
   * `provision` and `push-main` run bash: a stand-in on PATH that records
   * its pid and sleeps, so the signal finds it still running.
   */
  for (const args of [["provision", "40"], ["push-main"]]) {
    it(`leaves no child behind for azelf ${args[0]} under SIGTERM`, async () => {
      c = makeConsumer({});
      const bin = join(c.root, "fake-bin");
      mkdirSync(bin);
      const pidFile = join(c.root, "child.pid");
      writeFileSync(
        join(bin, "bash"),
        `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`,
      );
      chmodSync(join(bin, "bash"), 0o755);

      d = startAzelf(c, args, {
        env: { PATH: `${bin}:${process.env.PATH}` },
      });
      const deadline = Date.now() + WAIT_LIMIT_MS;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const child = Number(readFileSync(pidFile, "utf8").trim());

      process.kill(d.pid, "SIGTERM");
      expect(await d.exited).toBe(143);
      const alive = (() => {
        try {
          process.kill(child, 0);
          return true;
        } catch {
          return false;
        }
      })();
      expect(alive).toBe(false);
    });
  }

  /**
   * The same in the wrapper's first moment, when it does not have its child
   * yet. The handlers were registered after the spawn, so a signal in between
   * ended the wrapper and left the child running.
   */
  for (const [sig, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    for (const at of ["before", "after"] as const) {
      it(`leaves no child behind on a ${sig} just ${at} the child is started`, async () => {
        c = makeConsumer({});
        const bin = join(c.root, "fake-bin");
        mkdirSync(bin);
        writeFileSync(join(bin, "bash"), "#!/bin/sh\nexec sleep 30\n");
        chmodSync(join(bin, "bash"), 0o755);
        const spawning = heldSpawn(c, at);

        d = startAzelf(c, ["push-main"], {
          env: { ...spawning.env, PATH: `${bin}:${process.env.PATH}` },
        });
        await spawning.held();
        process.kill(d.pid, sig);
        spawning.release();

        // The signal's code comes from the child: the wrapper started it,
        // passed the signal on, and exited only once it was gone.
        expect(await d.exited).toBe(code);
        const child = spawning.childPid();
        expect(child).toBeGreaterThan(0);
        expect(() => process.kill(child as number, 0)).toThrow("ESRCH");
      });
    }
  }
});

/**
 * Bumping azelf in the main checkout mid-wave: the dispatcher keeps its own
 * code, and everything it starts from then on runs the new scripts. It runs
 * here from a copy of the package, with a `.bun-tag` as bun writes one, so
 * the test can replace the install under it; azelf has no runtime
 * dependencies, so a copy runs.
 */
describe("azelf changing under a running dispatcher", () => {
  it("says so once, naming both versions", async () => {
    c = makeConsumer({ worktrees: [40] });
    const pkg = join(c.root, "pkg");
    for (const f of ["scripts", "index.ts", "package.json"]) {
      cpSync(join(AZELF, f), join(pkg, f), { recursive: true });
    }
    const tag = (sha: string) =>
      writeFileSync(join(pkg, ".bun-tag"), `chintonicc-azelf-${sha}\n`);
    tag("a3899a5");
    sessions.push(fakeSession(c, 40));

    d = startDispatcher(c, ["-y", "--interval", "1", "40"], {
      dispatcher: join(pkg, "scripts", "slice-run.ts"),
    });
    await d.until("  azelf: a3899a5");
    await d.until("[round 1]");
    tag("6383445");
    const CHANGED =
      "azelf changed under this run: a3899a5 → 6383445. This dispatcher is still running a3899a5; the sessions and lands it starts run 6383445 from now on. Restart it (the same command) when nothing is landing.";
    await d.until(CHANGED);
    // Three more rounds, each of which reads the version again.
    await d.until(/6383445 from now on[\s\S]*(\[round \d+\][\s\S]*){3}/);

    expect(d.output().split(CHANGED).length - 1).toBe(1);
  });
});

/**
 * The config is read once, at start. On consumer-b `ciRuns` was commented out
 * of a running dispatcher's config to turn CI off, and the edit did nothing
 * until a restart, with nothing to say so.
 */
describe("a config edited under a running dispatcher", () => {
  it("is said to be read once at start", () => {
    c = makeConsumer({ worktrees: [40], gate: ["true"] });
    const r = runDispatcher(c, ["-y", "--once", "40"]);

    expect(r.out).toContain(
      "  config: slice.config.ts, read once at start — an edit reaches this run's gates when the run is started again.",
    );
  });

  it("says so once per change, with the command that applies it", async () => {
    c = makeConsumer({ worktrees: [40] });
    sessions.push(fakeSession(c, 40));
    d = startDispatcher(c, ["-y", "--interval", "1", "40"]);
    await d.until("[round 1]");

    const config = join(c.main, "slice.config.ts");
    const touch = (minutes: number) => {
      const at = new Date(Date.now() + minutes * 60_000);
      utimesSync(config, at, at);
    };
    const CHANGED =
      /slice\.config\.ts changed at \d\d:\d\d, after this run started\. This run keeps the config it started with, gates included; slice-land\.sh and the sessions' own azelf gates read the new one\. To apply the change here: stop this run with Ctrl-C when nothing is landing, then\n\n {4}\S.* run -y --interval 1 40\n/g;
    const said = () => (d?.output() ?? "").match(CHANGED)?.length ?? 0;

    touch(1);
    await d.until(/after this run started[\s\S]*(\[round \d+\][\s\S]*){3}/);
    expect(said()).toBe(1);

    touch(2);
    await d.until(/(after this run started[\s\S]*){2}/);
    expect(said()).toBe(2);
  });
});

describe("the command line", () => {
  /** The real CLI, from a directory with no slice.config.ts above it. */
  const azelf = (cwd: string, ...args: string[]) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => k !== "SLICE_REPO_ROOT" && k !== "SLICE_CONFIG",
      ),
    );
    const r = spawnSync("bun", [join(AZELF, "bin", "azelf.ts"), ...args], {
      cwd,
      encoding: "utf8",
      env,
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it("answers run --help with the flags, and plans nothing", () => {
    c = makeConsumer({ worktrees: [40] });
    const r = runDispatcher(c, ["--auto", "--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("-y ");
    expect(r.out).toContain("--interval");
    expect(r.out).not.toContain("reading the plan");
  });

  it("refuses a flag it does not know, and plans nothing", () => {
    c = makeConsumer({ worktrees: [40] });
    const r = runDispatcher(c, ["--hepl"]);
    expect(r.code).toBe(64);
    expect(r.out).toContain(
      "unknown flag --hepl — azelf run --help lists them",
    );
    expect(r.out).not.toContain("reading the plan");
  });

  it("leaves a value flag's argument alone", () => {
    c = makeConsumer({ worktrees: [40] });
    const r = runDispatcher(c, ["--max", "-1", "--plan"]);
    expect(r.out).not.toContain("unknown flag");
    expect(r.out).toContain("reading the plan");
  });

  it("prints azelf's usage to stdout on -h, and run's without a config", () => {
    c = makeConsumer({});
    const top = azelf(c.root, "-h");
    expect(top.code).toBe(0);
    expect(top.stdout).toContain("azelf run --help lists every flag");

    const run = azelf(c.root, "run", "--help");
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("--no-auto-resolve");
  });
});

/**
 * A tracker read that fails mid-run is no news: the ticket keeps its last
 * state and the round goes on. Only a tracker that has stopped answering
 * altogether ends the run, and then through its normal ending.
 */
describe("a tracker that stops answering", () => {
  const count = (text: string, want: string) => text.split(want).length - 1;

  it("rides out a brief outage, says so once each way, and lands", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sessions.push(fakeSession(c, 40));
    d = startDispatcher(c, ["-y", "--interval", "1", "40"], {
      env: { SLICE_HEARTBEAT_SECONDS: "600" },
    });
    await d.until("[round 1] 1 running");

    c.trackerDown(true);
    await d.until(
      'couldn\'t read #40 from Fake — keeping its last state, trying again next round: Post "https://api.github.com/graphql": EOF',
    );
    await new Promise((r) => setTimeout(r, 3_000));
    c.trackerDown(false);
    await d.until(/Fake answers again \(#40 unreadable for \d+ rounds\)/);

    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until("plan complete");
    expect(await d.exited).toBe(0);
    expect(count(d.output(), "couldn't read")).toBe(1);
    expect(count(d.output(), "answers again")).toBe(1);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  describe("at the start", () => {
    const UNREACHABLE =
      /tracker unreachable: gh issue view 40 \(Post "https:\/\/api\.github\.com\/graphql": EOF\)/;

    it("under -y waits for it, says so once, and goes on", async () => {
      c = makeConsumer({ worktrees: [40] });
      sessions.push(fakeSession(c, 40));
      c.trackerDown(true);
      d = startDispatcher(c, ["--once", "-y", "40"], {
        env: { SLICE_TRACKER_OUTAGE_SECONDS: "20" },
      });
      await d.until("— trying again for up to 20 seconds");
      expect(d.output()).toMatch(UNREACHABLE);

      c.trackerDown(false);
      await d.until("--once: stopping here.");
      expect(await d.exited).toBe(0);
      expect(count(d.output(), "tracker unreachable")).toBe(1);
    });

    it("under -y stops at the ceiling with one line and exit 75, no stack", () => {
      c = makeConsumer({ worktrees: [40] });
      c.trackerDown(true);
      const r = runDispatcher(c, ["--once", "-y", "40"], {
        env: { SLICE_TRACKER_OUTAGE_SECONDS: "1" },
      });
      expect(r.code).toBe(75);
      expect(r.out).toMatch(UNREACHABLE);
      expect(r.out).toContain("✗ tracker unreachable");
      expect(r.out).not.toMatch(/^\s+at /m);
    });

    it("under -y starts the wait again after a sleep", async () => {
      c = makeConsumer({ worktrees: [40] });
      sessions.push(fakeSession(c, 40));
      c.trackerDown(true);
      const clock = sleepingClock(c);
      d = startDispatcher(c, ["--once", "-y", "40"], {
        env: { ...clock.env, SLICE_TRACKER_OUTAGE_SECONDS: "20" },
      });
      await d.until("— trying again for up to 20 seconds");
      writeFileSync(clock.path, "3600000");
      // It reads every five seconds: one more read has failed since.
      await new Promise((r) => setTimeout(r, 7_000));
      c.trackerDown(false);
      await d.until("--once: stopping here.");
      expect(await d.exited).toBe(0);
    });

    it("without -y says it at once, exit 75", () => {
      c = makeConsumer({ worktrees: [40] });
      c.trackerDown(true);
      const r = runDispatcher(c, ["--plan", "40"]);
      expect(r.code).toBe(75);
      expect(r.out).toMatch(UNREACHABLE);
      expect(r.out).not.toContain("trying again");
      expect(r.out).not.toMatch(/^\s+at /m);
    });
  });

  it("does not count time the Mac slept towards the ceiling", async () => {
    c = makeConsumer({ worktrees: [40] });
    sessions.push(fakeSession(c, 40));
    const clock = sleepingClock(c);
    d = startDispatcher(c, ["-y", "--interval", "1", "40"], {
      env: { ...clock.env, SLICE_SLEEP_GAP_SECONDS: "600" },
    });
    await d.until("[round 1] 1 running");
    c.trackerDown(true);
    await d.until("couldn't read #40");
    writeFileSync(clock.path, "3600000");
    const round = Number(
      d.output().match(/\[round (\d+)\](?!.*\[round)/s)?.[1],
    );
    await d.until(`[round ${round + 3}]`);
    expect(d.output()).not.toContain("the dispatcher stopped");

    // Awake for the half hour, in steps that are no sleep: it still ends.
    for (const min of [5, 10, 15, 20, 25, 31]) {
      writeFileSync(clock.path, String((60 + min) * 60_000));
      await new Promise((r) => setTimeout(r, 1_500));
    }
    await d.until("Fake has not answered for 30 minutes");
    expect(await d.exited).toBe(1);
  });

  it("stops after the outage ceiling, names what is still running, and says how to resume", async () => {
    c = makeConsumer({ worktrees: [40] });
    sessions.push(fakeSession(c, 40));
    d = startDispatcher(c, ["-y", "--interval", "1", "40"], {
      env: {
        SLICE_HEARTBEAT_SECONDS: "600",
        SLICE_TRACKER_OUTAGE_SECONDS: "2",
      },
    });
    await d.until("[round 1] 1 running");

    c.trackerDown(true);
    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(out).toMatch(
      /✗ the dispatcher stopped in round \d+: Fake has not answered for 2 seconds\n {2}still running, with nothing to land them: #40\n/,
    );
    expect(out).toContain(
      "To pick the run up again:\n\n    ./scripts/azelf run -y --interval 1 40\n",
    );
  });

  it("does not start a landed ticket whose close failed, and closes it itself", async () => {
    c = makeConsumer({ worktrees: [40, 41], remote: true, agent: ["true"] });
    c.setTicket("40", {});
    c.setTicket("41", {});
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    sessions.push(fakeSession(c, 41));
    c.closeFails(true);

    d = startDispatcher(c, ["-y", "--interval", "1", "40", "41"], {
      env: { SLICE_HEARTBEAT_SECONDS: "600" },
    });
    await d.until("warning: couldn't close #40");
    await d.until(
      "couldn't close #40 on Fake — it landed; trying again every round: Post",
    );
    // The rounds in between read #40 open. None of them starts it again.
    await new Promise((r) => setTimeout(r, 2_500));
    expect(d.output()).not.toContain("prepping #40");
    expect(count(d.output(), "couldn't close #40 on Fake")).toBe(1);

    c.closeFails(false);
    await d.until("closed #40 — the close after its land had failed");
    const tickets = JSON.parse(readFileSync(c.ticketsFile, "utf8"));
    expect(tickets["40"].state).toBe("closed");
    // With the comment the land would have left, and whose close this was.
    const closes = readFileSync(c.closeFile, "utf8");
    expect(closes).toContain("40\nLanded on main via slice-land.sh.");
    expect(closes).toContain("Closed by the dispatcher on a later round");
    expect(existsSync(join(c.main, ".git", "azelf-close-40.txt"))).toBe(false);
    // Its worktree and branch went with the land: nothing is left to finish.
    expect(existsSync(join(c.main, ".git", "azelf-landed-40.txt"))).toBe(false);
    expect(d.output()).not.toContain("prepping #40");
  });
});

/**
 * caffeinate for the life of the run, on macOS: started with the run's pid,
 * so it ends when the run does.
 */
describe("keepAwake", () => {
  it.runIf(process.platform === "darwin")(
    "keeps the Mac awake while the run lasts, and not after",
    async () => {
      c = makeConsumer({
        worktrees: [40],
        remote: true,
        agent: ["true"],
        configExtra: "keepAwake: true,",
      });
      sessions.push(fakeSession(c, 40));
      d = startDispatcher(c, ["-y", "--interval", "1", "40"]);
      await d.until("keeping this Mac awake while the run lasts");
      const pgrep = () =>
        spawnSync("pgrep", ["-f", `caffeinate -is -w ${d?.pid}$`], {
          encoding: "utf8",
        }).stdout.trim();
      expect(pgrep()).not.toBe("");

      await d.stop();
      const deadline = Date.now() + WAIT_LIMIT_MS;
      while (pgrep() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(pgrep()).toBe("");
    },
  );

  it("is off with keepAwake: false, and for --once", () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    sessions.push(fakeSession(c, 40));
    expect(runDispatcher(c, ["-y", "--once", "40"]).out).not.toContain(
      "keeping this Mac awake",
    );
  });
});

/**
 * On battery a closed lid sleeps the Mac whatever caffeinate holds, and a
 * sleeping Mac pauses the run. On consumer-b's #227 evening both happened and
 * the run said neither. The power source comes from a stand-in `pmset`
 * (fixture.ts) reading the file FAKE_PMSET names.
 */
describe("the run says when the Mac sleeps", () => {
  const BATTERY_LINE = "on battery: closing the lid puts this Mac to sleep";
  const ASLEEP = "this Mac was asleep";
  const count = (part: string) => (d?.output() ?? "").split(part).length - 1;
  const rounds = () => (d?.output().match(/\[round \d+\]/g) ?? []).length;
  const waitFor = async (what: string, ok: () => boolean) => {
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!ok()) {
      if (Date.now() > end) {
        throw new Error(`timed out waiting for ${what}:\n${d?.output()}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  /** Two more round lines than now: the state has been read again since. */
  const twoMoreRounds = () => {
    const now = rounds();
    return waitFor("two more rounds", () => rounds() >= now + 2);
  };
  const running = (power: string) => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    sessions.push(fakeSession(c, 40));
    const file = join(c.root, "power");
    writeFileSync(file, power);
    return file;
  };

  it.runIf(process.platform === "darwin")(
    "says it is on battery at the start, once",
    async () => {
      const power = running(PMSET_BATTERY);
      d = startDispatcher(c!, ["-y", "--interval", "1", "40"], {
        env: { FAKE_PMSET: power },
      });
      await d.until(/\[round 3\]/);
      expect(count(BATTERY_LINE)).toBe(1);
      expect(d.output()).toContain(
        "the run and its sessions pause until it wakes. Keep the lid open, or plug it in.",
      );
    },
  );

  it.runIf(process.platform === "darwin")(
    "says nothing on mains power, and says it once at each change to battery",
    async () => {
      const power = running(PMSET_AC);
      d = startDispatcher(c!, ["-y", "--interval", "1", "40"], {
        env: { FAKE_PMSET: power },
      });
      await d.until(/\[round 2\]/);
      expect(count(BATTERY_LINE)).toBe(0);

      writeFileSync(power, PMSET_BATTERY);
      await waitFor("the battery line", () => count(BATTERY_LINE) === 1);
      await twoMoreRounds();
      expect(count(BATTERY_LINE)).toBe(1);

      // Plugged in, then out again: a new change to battery, said again.
      writeFileSync(power, PMSET_AC);
      await twoMoreRounds();
      writeFileSync(power, PMSET_BATTERY);
      await waitFor("the second battery line", () => count(BATTERY_LINE) === 2);
    },
  );

  it("is not said for --once", () => {
    const power = running(PMSET_BATTERY);
    expect(
      runDispatcher(c!, ["-y", "--once", "40"], { env: { FAKE_PMSET: power } })
        .out,
    ).not.toContain(BATTERY_LINE);
  });

  /**
   * A stopped process stands in for a sleeping Mac: either way the wait
   * between two rounds takes longer by the wall clock than --interval.
   */
  it("says the run was paused when a wait between rounds took far longer than the interval", async () => {
    running(PMSET_AC);
    d = startDispatcher(c!, ["-y", "--interval", "2", "40"], {
      env: { SLICE_SLEEP_GAP_SECONDS: "1" },
    });
    await d.until(/\[round 2\]/);
    expect(count(ASLEEP)).toBe(0);

    process.kill(d.pid, "SIGSTOP");
    await new Promise((r) => setTimeout(r, 3000));
    process.kill(d.pid, "SIGCONT");

    await d.until(
      /this Mac was asleep, or this run was stopped, for about \d+ s between \d\d:\d\d and \d\d:\d\d; the run was paused, and so were its sessions/,
    );
    await twoMoreRounds();
    expect(count(ASLEEP)).toBe(1);
  });
});
