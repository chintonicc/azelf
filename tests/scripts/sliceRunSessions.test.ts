import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  type Consumer,
  type Dispatcher,
  asleepSession,
  azelfCli,
  commitIn,
  deadPid,
  endConsumer,
  fakeSession,
  git,
  makeConsumer,
  ownedBy,
  runDispatcher,
  sh,
  shResult,
  startDispatcher,
} from "./fixture";
import { endAfterEach, sessions } from "./runFixture";

/**
 * What the run makes of a session: finished, quiet, crashed, not started yet,
 * held, or handed over.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * Without --auto a session finishes, says so in its tab and sits at its
 * prompt, and its shell is alive: on consumer-b the run said "3 running" for
 * hours over three sessions that were done inside ten minutes, and the report
 * each wrote was in its tab and nowhere else. slice-finished.sh is what a
 * session says instead; the dispatcher counts it as waiting for a person and
 * names the report. It lands nothing: slice-done.sh stays the act that does.
 */
describe("a session whose turn is over", () => {
  const finished = () => {
    const fx = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sessions.push(fakeSession(fx, 40));
    return fx;
  };

  it("is waiting for you, not running, until its branch moves or it is marked done", async () => {
    c = finished();
    d = startDispatcher(c, ["-y", "--interval", "1", "40"]);
    await d.until("[round 1] 1 running · 0 blocked · 1 open");

    sh(
      c.wt(40),
      "./scripts/slice-finished.sh -m 'Built a.txt. Look at line 1.'",
    );
    await d.until("0 running · 1 waiting for you · 0 blocked · 1 open");
    const head = git(c.wt(40), "rev-parse", "--short=7", "HEAD");
    expect(d.output()).toContain(
      `#40 finished its turn at ${head} — report in ${c.wt(
        40,
      )}/.slice-finished\n  read it, then ./scripts/slice-done.sh there lands it, or tell the session to go on`,
    );
    expect(d.output()).not.toContain("landing #40");

    // The session went on: the marker names an older head, and it is running.
    commitIn(c.wt(40), "a.txt", "aa\n", "feat: more a");
    await d.until(/(1 running · 0 blocked · 1 open[\s\S]*){2}/);

    // Said again at the new head, once.
    sh(c.wt(40), "./scripts/slice-finished.sh -m 'Built more a.'");
    await d.until(/(finished its turn at [\s\S]*){2}/);
    expect(d.output().match(/finished its turn at/g)?.length).toBe(2);

    // Marked done: the marker goes, and the slice is to land.
    sh(c.wt(40), "./scripts/slice-done.sh");
    expect(existsSync(join(c.wt(40), ".slice-finished"))).toBe(false);
    await d.until("✓ closed #40");
  });

  it("says a stuck session is stuck, with the first line of its report", async () => {
    c = finished();
    writeFileSync(join(c.wt(40), "b.txt"), "half\n");
    sh(
      c.wt(40),
      "./scripts/slice-finished.sh --stuck -m $'gates red: test_b fails\\nb.txt is uncommitted'",
    );

    d = startDispatcher(c, ["-y", "--interval", "1", "40"]);
    await d.until("0 running · 1 waiting for you · 0 blocked · 1 open");
    expect(d.output()).toContain(
      `#40 is stuck: gates red: test_b fails\n  its report: ${c.wt(
        40,
      )}/.slice-finished — a person takes it from here`,
    );
  });

  // A run that ends (--once here, a signal in the next test) says
  // at the end what is still waiting, and what releases it.
  it("lists them when the run exits", () => {
    c = finished();
    sh(c.wt(40), "./scripts/slice-finished.sh -m 'Built a.txt.'");

    const r = runDispatcher(c, ["-y", "--once", "40"]);

    // --once stops before the round line; the block at the end is the point.
    expect(r.out).toContain("── waiting for you (1)");
    const head = git(c.wt(40), "rev-parse", "--short=7", "HEAD");
    expect(r.out).toContain(
      `  #40  finished at ${head}\n     report: ${c.wt(
        40,
      )}/.slice-finished\n     ./scripts/slice-done.sh in ${c.wt(40)} lands it`,
    );
    expect(r.out).toContain("Their sessions are still open in their tabs");
  });

  // A run stopped by a signal used to end where it stood, with none of this.
  it("lists them when the run is stopped with SIGTERM, and exits 143", async () => {
    c = finished();
    sh(c.wt(40), "./scripts/slice-finished.sh -m 'Built a.txt.'");

    d = startDispatcher(c, ["-y", "--interval", "30", "40"]);
    await d.until("1 waiting for you");
    const code = await d.stop();

    expect(code).toBe(143);
    expect(d.output()).toContain(
      "SIGTERM — stopping after this round. Sessions keep running in their tabs.",
    );
    expect(d.output()).toContain("── waiting for you (1)");
    expect(d.output()).toContain(
      "To pick the run up again:\n\n    ./scripts/azelf run -y --interval 30 40",
    );
  });
});

/**
 * A live session that shows no sign of work is quiet, not running. On
 * consumer-b a session died when the Mac slept and the run said "1 running"
 * for 1.5 hours. Everything a sign could come from is backdated here.
 */
describe("a quiet session", () => {
  const old = (path: string) => {
    const t = new Date(Date.now() - 10 * 60_000);
    utimesSync(path, t, t);
  };
  const quietOne = (extra = "quietAfterMinutes: 1,") => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      configExtra: extra,
    });
    writeFileSync(join(fx.wt(40), "a.txt"), "a\n");
    git(fx.wt(40), "add", "a.txt");
    sh(
      fx.wt(40),
      `GIT_COMMITTER_DATE=@${
        Math.floor(Date.now() / 1000) - 600
      } git commit -qm 'feat: a' --date=@${
        Math.floor(Date.now() / 1000) - 600
      }`,
    );
    sessions.push(fakeSession(fx, 40));
    old(join(fx.wt(40), ".slice-live"));
    return fx;
  };
  const cfg = () => {
    const dir = join((c as Consumer).root, "claude");
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  it("is counted apart from running and said once, until a file changes", async () => {
    c = quietOne();
    d = startDispatcher(c, ["-y", "--interval", "1", "40"], {
      env: { CLAUDE_CONFIG_DIR: cfg() },
    });

    await d.until("0 running · 1 quiet · 0 blocked · 1 open");
    expect(d.output()).toMatch(
      /#40 has been quiet for 10 min — no changed file, no commit since \d\d:\d\d\n {2}its session may have stopped \(the Mac slept, an API error\), be waiting at its prompt, or still be thinking: look at its tab/,
    );
    await d.until(/(\[round \d+\][^\n]*\n[\s\S]*){3}/);
    expect(d.output().match(/has been quiet for/g)?.length).toBe(1);

    writeFileSync(join(c.wt(40), "b.txt"), "b\n");
    await d.until("1 running · 0 blocked · 1 open");
    await d.stop();
    expect(d.output()).not.toContain("── quiet (");
  });

  it("is not quiet while its transcript moves, and names the transcript when it stops", () => {
    c = quietOne();
    const root = cfg();
    const dir = join(
      root,
      "projects",
      realpathSync(c.wt(40)).replace(/[^a-zA-Z0-9]/g, "-"),
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "s.jsonl"), "{}\n");

    const live = runDispatcher(c, ["-y", "--once", "40"], {
      env: { CLAUDE_CONFIG_DIR: root },
    });
    expect(live.out).not.toContain("has been quiet");

    old(join(dir, "s.jsonl"));
    const quiet = runDispatcher(c, ["-y", "--once", "40"], {
      env: { CLAUDE_CONFIG_DIR: root },
    });
    expect(quiet.out).toContain(
      "#40 has been quiet for 10 min — no changed file, no commit, nothing in its transcript since",
    );
    expect(quiet.out).toContain("── quiet (1)");
    expect(quiet.out).toContain("  #40  no sign of work since ");
  });

  /**
   * On consumer-b the only line a person acted on, 30 minutes after a slice
   * handed itself over, said its session may have stopped.
   */
  it("is not called quiet while held: the hold is said once more, and quiet again after the release", async () => {
    // Three seconds, so that a hold outlives it.
    c = quietOne("quietAfterMinutes: 0.05,");
    d = startDispatcher(c, ["-y", "--interval", "1", "40"], {
      env: { CLAUDE_CONFIG_DIR: cfg() },
    });
    await d.until("#40 has been quiet for 10 min");

    sh(
      c.wt(40),
      './scripts/slice-done.sh --hand-over "sign in to the database, then apply 0042"',
    );
    const HELD =
      /held by its session since \d\d:\d\d \(sign in to the database, then apply 0042\) — not landing or relaunching it until azelf release 40, then tell its session to go on/;
    await d.until(new RegExp(`\n {2}#40 is ${HELD.source}`));
    const REMINDER = new RegExp(
      `\n\\[round \\d+\\] #40 is still ${HELD.source}`,
      "g",
    );
    await d.until(new RegExp(REMINDER.source));
    // Longer than the quiet time again: neither line comes a second time.
    await new Promise((r) => setTimeout(r, 5_000));
    expect(d.output().match(REMINDER)).toHaveLength(1);
    expect(d.output().match(/#40 is held by/g)).toHaveLength(1);
    expect(d.output().match(/has been quiet for/g)).toHaveLength(1);

    expect(azelfCli(c, "release", "40").code).toBe(0);
    await d.until(
      /#40 is no longer held — back in the run\.[\s\S]*#40 has been quiet for 10 min/,
    );
    await d.stop();
    expect(d.output().match(/has been quiet for/g)).toHaveLength(2);
  });

  it("is never said with quietAfterMinutes: 0", () => {
    c = quietOne("quietAfterMinutes: 0,");
    const r = runDispatcher(c, ["-y", "--once", "40"], {
      env: { CLAUDE_CONFIG_DIR: cfg() },
    });
    expect(r.out).not.toContain("has been quiet");
    expect(r.out).not.toContain("── quiet (");
  });
});

/**
 * A session that died without its EXIT trap (a crash, a restart, a killed
 * tab) leaves `.slice-live` behind. The dispatcher checks the pid in it, and
 * a slice whose session is gone is relaunched rather than landed, whatever it
 * left in the worktree. These consumers start sessions for real; the fake
 * agent writes the prompt it was given next to the worktree.
 */
describe("a session that crashed", () => {
  const WRITE_PROMPT = 'printf "%s\\n" "$1" > "$(dirname "$PWD")/prompt"';
  const ALREADY =
    "This worktree already has work from an earlier session of this ticket that ended before it finished — see `git log main..HEAD` and `git status`. Continue from it; don't start over.";
  const AUTO = ["--auto", "--once", "-y", "--no-review", "40"];

  const waitFor = async (what: string, ok: () => boolean) => {
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!ok()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  /** ticket/40 with one commit, and an agent that records its prompt. */
  const withCommit = () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["bash", "-c", WRITE_PROMPT, "agent"],
      launch: true,
    });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    return fx;
  };

  /** What the relaunched session's agent was told, once that session is over. */
  const relaunchPrompt = async (fx: Consumer) => {
    const prompt = join(fx.root, "prompt");
    await waitFor(
      "the relaunched session",
      () => existsSync(prompt) && !existsSync(join(fx.wt(40), ".slice-live")),
    );
    return readFileSync(prompt, "utf8");
  };

  const gone = (pid: number) =>
    `#40: its session (pid ${pid}) ended without clearing .slice-live — a crash, a restart, or a killed tab. Relaunching it.`;

  it("relaunches a slice whose session died, and does not land its dirty tree", async () => {
    c = withCommit();
    writeFileSync(join(c.wt(40), "b.txt"), "half\n");
    const pid = deadPid();
    writeFileSync(join(c.wt(40), ".slice-live"), `${pid}\n`);

    const r = runDispatcher(c, AUTO);

    expect(r.out).toContain(gone(pid));
    // Not tried and refused: not tried at all.
    expect(r.out).not.toContain("marked done");
    expect(r.out).toContain("started #40");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("init");
    expect(await relaunchPrompt(c)).toContain(ALREADY);
    // Deleted by the session that picked the work up.
    expect(existsSync(join(c.wt(40), ".slice-interrupted"))).toBe(false);
    expect(readFileSync(join(c.wt(40), "b.txt"), "utf8")).toBe("half\n");
  });

  it("relaunches it with a clean tree too: .slice-interrupted decides", async () => {
    c = withCommit();
    const pid = deadPid();
    writeFileSync(join(c.wt(40), ".slice-live"), `${pid}\n`);

    const r = runDispatcher(c, AUTO);

    expect(r.out).toContain(gone(pid));
    // Not tried and refused: not tried at all.
    expect(r.out).not.toContain("marked done");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("init");
    expect(await relaunchPrompt(c)).toContain(ALREADY);
  });

  it("relaunches a dirty slice whose marker was deleted by hand", async () => {
    c = withCommit();
    writeFileSync(join(c.wt(40), "b.txt"), "half\n");

    const r = runDispatcher(c, AUTO);

    expect(r.out).not.toContain("ended without clearing");
    // Not tried and refused: not tried at all.
    expect(r.out).not.toContain("marked done");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("init");
    expect(await relaunchPrompt(c)).toContain(ALREADY);
  });

  it("reads a pid that is running something else as gone", async () => {
    c = withCommit();
    writeFileSync(join(c.wt(40), ".slice-live"), `${process.pid}\n`);

    const r = runDispatcher(c, AUTO);

    expect(r.out).toContain(gone(process.pid));
    // Not tried and refused: not tried at all.
    expect(r.out).not.toContain("marked done");
    await relaunchPrompt(c);
  });

  it("leaves a real session alone across rounds, and tells a new one nothing extra", async () => {
    const tag = String(3000 + Math.floor(Math.random() * 5000));
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["bash", "-c", `${WRITE_PROMPT}; exec sleep ${tag}`, "agent"],
      launch: true,
    });
    const fx = c;
    try {
      d = startDispatcher(fx, ["--auto", "-y", "--interval", "1", "40"]);
      await d.until("started #40");
      await waitFor("the session's marker", () =>
        existsSync(join(fx.wt(40), ".slice-live")),
      );
      // Past the launcher's 5s grace, so only the pid check keeps it running.
      await new Promise((r) => setTimeout(r, 6_000));
      const rounds = () => d?.output().match(/\[round \d+\] 1 running/g) ?? [];
      const seen = rounds().length;
      await waitFor("two more rounds", () => rounds().length >= seen + 2);

      expect(d.output()).not.toContain("ended without clearing");
      expect(existsSync(join(fx.wt(40), ".slice-live"))).toBe(true);
      expect(readFileSync(join(fx.root, "prompt"), "utf8")).not.toContain(
        "already has work",
      );
    } finally {
      spawnSync("pkill", ["-f", `sleep ${tag}`]);
    }
  });

  it("still lands a slice that committed everything and closed its session", () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");

    const r = runDispatcher(c, AUTO);

    expect(r.out).toContain("landing #40");
    expect(r.code).toBe(0);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });
});

/**
 * consumer-b's Backend #227: a tab's slice-session.sh started, the Mac slept
 * before it wrote `.slice-live`, and the dispatcher woke past its launch
 * window by the wall clock, found no marker and opened a second tab. A
 * slice-session.sh for the ticket that is still running is a start on its
 * way, whatever the clock says. The stand-ins never claim; `wake` ends them.
 */
describe("a start the Mac slept on", () => {
  const AUTO = ["--auto", "-y", "--no-review", "--interval", "1", "40"];
  const starts = () => d?.output().match(/started #40/g)?.length ?? 0;

  it("is not launched again while its slice-session.sh runs, and is once that is gone", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, launch: "asleep" });
    const fx = c;
    d = startDispatcher(fx, AUTO);
    await d.until("started #40");
    // Past the launcher's 5s window, by several rounds.
    await new Promise((r) => setTimeout(r, 8_000));

    expect(d.output()).not.toContain("never came up");
    expect(starts()).toBe(1);
    expect(existsSync(join(fx.wt(40), ".slice-live"))).toBe(false);

    // Gone without coming up: launched again, as before.
    writeFileSync(join(fx.root, "wake"), "");
    await d.until(/started #40[\s\S]*started #40/);
  });

  it("counts one started by hand in the main checkout", () => {
    c = makeConsumer({ worktrees: [40], remote: true });
    asleepSession(c, 40, c.main);

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain("--once: stopping here.");
    expect(r.out).not.toContain("starting #40");
  });

  it("does not count one for the same number in another checkout", () => {
    c = makeConsumer({ worktrees: [40], remote: true });
    const other = join(c.root, "other");
    mkdirSync(other);
    asleepSession(c, 40, other);

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain("starting #40");
  });
});

/**
 * A session has the prompt of the run that started it. A run under --auto that
 * finds one started without it says so in the worktree, where the session can
 * check it, and does not land it for that.
 */
describe(".slice-run-mode", () => {
  const AUTO = ["--auto", "--once", "-y", "--no-review", "40"];
  const mode = (fx: Consumer) => join(fx.wt(40), ".slice-run-mode");
  /** A commit in #40, and a session the dispatcher takes for #40's. */
  const open = (extra: string[] = []) => {
    const fx = makeConsumer({ worktrees: [40], remote: true });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    const script = join(fx.root, "slice-session.sh");
    writeFileSync(script, "while :; do sleep 0.2; done\n");
    const s = ownedBy(
      fx,
      spawn("bash", [script, "40", ...extra], { stdio: "ignore" }),
    );
    writeFileSync(join(fx.wt(40), ".slice-live"), `${s.pid}\n`);
    return { fx, pid: s.pid };
  };

  it("is written for a session started without --auto, and the slice is not landed for it", () => {
    const { fx, pid } = open();

    const r = runDispatcher(fx, AUTO);

    expect(readFileSync(mode(fx), "utf8")).toMatch(/^auto\nWritten at /);
    expect(r.out).toContain(
      `#40: its session (pid ${pid}) was started without --auto, so it still waits for a person — ./scripts/slice-done.sh in its tab releases it; .slice-run-mode tells it, if it asks`,
    );
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("init");
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("is not written for a session told to land itself, on its command line or in its flags", async () => {
    const a = open(["--self-land"]);
    expect(runDispatcher(a.fx, AUTO).out).not.toContain(
      "started without --auto",
    );
    expect(existsSync(mode(a.fx))).toBe(false);
    await endConsumer(a.fx);

    const b = open();
    writeFileSync(join(b.fx.wt(40), ".slice-flags"), "--self-land\n");
    expect(runDispatcher(b.fx, AUTO).out).not.toContain(
      "started without --auto",
    );
    expect(existsSync(mode(b.fx))).toBe(false);
  });

  it("is not written where git does not ignore it, and the run still says so", () => {
    const { fx } = open();
    const exclude = join(fx.main, ".git", "info", "exclude");
    writeFileSync(
      exclude,
      readFileSync(exclude, "utf8").replace(".slice-run-mode\n", ""),
    );

    const r = runDispatcher(fx, AUTO);

    expect(existsSync(mode(fx))).toBe(false);
    expect(r.out).toContain("was started without --auto");
    expect(r.out).not.toContain(".slice-run-mode tells it");
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("is removed by a run without --auto", () => {
    const { fx } = open();
    writeFileSync(mode(fx), "auto\nold\n");

    const r = runDispatcher(fx, ["--once", "-y", "40"]);

    expect(existsSync(mode(fx))).toBe(false);
    expect(r.out).not.toContain("started without --auto");
  });

  it("is gone when the next session starts", () => {
    const fx = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    c = fx;
    writeFileSync(mode(fx), "auto\nold\n");

    sh(fx.main, "./scripts/slice-session.sh 40");

    expect(existsSync(mode(fx))).toBe(false);
  });
});

/**
 * A worktree in use by hand. On consumer-a a second session aborted a hand
 * re-port's rebase and removed its worktree, reading it as a leftover; the
 * hold is git's own worktree lock, which every part of azelf now respects.
 */
describe("a held worktree", () => {
  /** ticket/40 committed and marked done: what a land is waiting for. */
  const done = () => {
    const fx = makeConsumer({ worktrees: [40], remote: true });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return fx;
  };

  const SEEN =
    /#40 is held by the re-port session since \d\d:\d\d \(re-porting onto #39\) — not landing or relaunching it until azelf release 40/g;

  it("is not landed while held, says so once, and lands the round after its release", async () => {
    c = done();
    const held = azelfCli(
      c,
      "hold",
      "40",
      "--by",
      "the re-port session",
      "--why",
      "re-porting onto #39",
    );
    expect(held.code).toBe(0);
    d = startDispatcher(c, [
      "--auto",
      "-y",
      "--no-review",
      "--interval",
      "1",
      "40",
    ]);
    await d.until(SEEN);
    await d.until(/\[round 3\]/);
    expect(d.output()).toContain("1 open · 1 held — land one to advance");
    expect(d.output()).not.toContain("marked done");

    const released = azelfCli(c, "release", "40");
    expect(released.out).toContain(
      `the running dispatcher (pid ${d.pid}) takes it back next round`,
    );
    await d.until("plan complete");

    const out = d.output();
    expect(out.match(SEEN)).toHaveLength(1);
    expect(out).toContain("#40 is no longer held — back in the run.");
    expect(await d.exited).toBe(0);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("is taken and given back from the command line, and git will not remove it meanwhile", () => {
    c = makeConsumer({ worktrees: [40] });
    const wt = c.wt(40);

    const none = azelfCli(c, "hold", "99");
    expect(none.out).toContain("#99: no worktree at");
    expect(none.code).toBe(1);

    const held = azelfCli(c, "hold", "40", "--by", "the re-port session");
    expect(held.code).toBe(0);
    expect(held.out).toContain(
      "✓ held #40 for the re-port session — nothing lands, relaunches or removes it until azelf release 40",
    );
    expect(readFileSync(join(wt, ".slice-hold"), "utf8")).toContain(
      "azelf release 40",
    );
    // Ignored, so the slice is still clean.
    expect(git(wt, "status", "--porcelain")).toBe("");
    expect(git(c.main, "worktree", "list", "--porcelain")).toContain(
      "locked azelf hold: the re-port session since ",
    );

    const again = azelfCli(c, "hold", "40");
    expect(again.code).toBe(1);
    expect(again.out).toMatch(
      /#40 is already held by the re-port session since \d\d:\d\d — azelf release 40 first/,
    );
    expect(() =>
      git(c?.main as string, "worktree", "remove", "--force", wt),
    ).toThrow();

    const released = azelfCli(c, "release", "40");
    expect(released.code).toBe(0);
    expect(released.out).toContain("✓ released #40");
    expect(released.out).toContain(
      "no running dispatcher has #40 — azelf run --auto 40 picks it up",
    );
    expect(existsSync(join(wt, ".slice-hold"))).toBe(false);
    expect(azelfCli(c, "release", "40").out).toContain(
      "#40 is not held — nothing to release",
    );
  });

  it("says a session running in it carries on", async () => {
    c = makeConsumer({ worktrees: [40] });
    const s = fakeSession(c, 40);
    sessions.push(s);
    expect(azelfCli(c, "hold", "40").out).toContain(
      `a session is running in it (pid ${s.pid}): it carries on, and is neither landed nor relaunched while the hold stands`,
    );
  });

  it("counts a lock someone put on with git, which release leaves to git, and the run's end lists it", () => {
    c = done();
    git(c.main, "worktree", "lock", "--reason", "bisecting", c.wt(40));

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(
      `#40 is locked in git (bisecting) — not landing or relaunching it until git worktree unlock ${c.wt(
        40,
      )}`,
    );
    expect(r.out).not.toContain("marked done");
    expect(r.out).toContain(
      `── held (1) ───────────────────────────────\n  #40  locked in git (bisecting)\n     release: git worktree unlock ${c.wt(
        40,
      )}`,
    );
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("init");

    const released = azelfCli(c, "release", "40");
    expect(released.code).toBe(1);
    expect(released.out).toContain(
      `#40's worktree is locked in git (bisecting), not held by azelf hold — if whoever locked it is done: git worktree unlock ${c.wt(
        40,
      )}`,
    );
  });

  it("gets no session, though it can be provisioned", () => {
    c = makeConsumer({ worktrees: [40], agent: ["true"] });
    azelfCli(c, "hold", "40", "--by", "the re-port session");

    const r = shResult(c.main, "./scripts/slice-session.sh 40");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(
      /error: #40 is held by the re-port session since \d\d:\d\d — azelf release 40 first\. A held worktree gets no session; azelf provision 40 provisions it without one\./,
    );
    expect(existsSync(join(c.wt(40), ".slice-live"))).toBe(false);

    const p = azelfCli(c, "provision", "40");
    expect(p.code).toBe(0);
    expect(p.out).toContain("✓ provisioned — nothing launched");
  });
});

/**
 * A slice only a person can get further hands itself over with
 * `slice-done.sh --hand-over`. On consumer-a two such slices sat idle in their
 * tabs instead. Had either tab been closed on a clean tree with commits, the
 * slice would have read as finished under --auto and landed half a ticket.
 */
describe("a slice that handed itself over", () => {
  const WRITE_PROMPT = 'printf "%s\\n" "$1" > "$(dirname "$PWD")/prompt"';
  const AUTO = ["--auto", "--once", "-y", "--no-review", "40"];
  const SAID =
    /#40 is held by its session since \d\d:\d\d \(sign in to the database\) — not landing or relaunching it until azelf release 40, then tell its session to go on, or finish it by hand and run \.\/scripts\/slice-done\.sh in its worktree — a session that has ended is started again\n/;

  /** ticket/40, committed and clean, handed over by a session with this pid. */
  const handedOver = (pid: number) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["bash", "-c", WRITE_PROMPT, "agent"],
      launch: true,
    });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    writeFileSync(join(fx.wt(40), ".slice-live"), `${pid}\n`);
    sh(
      fx.wt(40),
      './scripts/slice-done.sh --hand-over "sign in to the database"',
    );
    return fx;
  };

  /** What the relaunched session's agent was told, once it is over. */
  const relaunchPrompt = async (fx: Consumer) => {
    const prompt = join(fx.root, "prompt");
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!existsSync(prompt) || existsSync(join(fx.wt(40), ".slice-live"))) {
      if (Date.now() > end) throw new Error("no relaunched session");
      await new Promise((r) => setTimeout(r, 100));
    }
    return readFileSync(prompt, "utf8");
  };

  it("is neither landed nor relaunched while held, and is relaunched, not landed, after its release", async () => {
    c = handedOver(4242);
    // The session ended the way one does: its EXIT trap cleared the marker.
    rmSync(join(c.wt(40), ".slice-live"));

    const held = runDispatcher(c, AUTO);
    expect(held.out).toMatch(SAID);
    expect(held.out).not.toContain("marked done");
    expect(held.out).not.toContain("started #40");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("init");

    expect(azelfCli(c, "release", "40").code).toBe(0);
    const after = runDispatcher(c, AUTO);
    expect(after.out).toContain("started #40");
    expect(after.out).not.toContain("marked done");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("init");
    expect(await relaunchPrompt(c)).toContain("Continue from it");
  });

  /** #41 landing behind a gate that waits, while #40's session is open. */
  const duringLand = (...args: string[]) => {
    const fx = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      agent: ["true"],
      gate: [
        "bash",
        "-c",
        "touch ../gating; while [ ! -f ../go ]; do sleep 0.1; done",
      ],
    });
    c = fx;
    sessions.push(fakeSession(fx, 40));
    commitIn(fx.wt(41), "b.txt", "b\n", "feat: b");
    sh(fx.wt(41), "./scripts/slice-done.sh");
    d = startDispatcher(fx, ["--auto", "-y", "--no-review", ...args]);
    return { fx, run: d };
  };
  const LONG = `sign in to the database's MCP server, then apply ${"migrations/0042_add_owner.sql and ".repeat(
    12,
  )}nothing else`;
  const handOverDuringLand = async (fx: Consumer) => {
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!existsSync(join(fx.root, "gating"))) {
      if (Date.now() > end) throw new Error("#41 never reached its gate");
      await new Promise((r) => setTimeout(r, 100));
    }
    sh(fx.wt(40), `./scripts/slice-done.sh --hand-over "${LONG}"`);
    writeFileSync(join(fx.root, "go"), "");
  };

  it("is said whole in the round after a land it was handed over during", async () => {
    const { fx, run } = duringLand("--interval", "1", "40", "41");
    await handOverDuringLand(fx);
    await run.until(/\[round 2\] [^\n]*1 held/);
    await run.stop();

    const out = run.output();
    const said = out.indexOf(`(${LONG}) — not landing or relaunching it until`);
    expect(said).toBeGreaterThan(out.indexOf("[round 1] 1 running"));
    expect(said).toBeLessThan(out.indexOf("[round 2]"));
  });

  it("is listed at the end of a run that stops right after that land", async () => {
    const { fx, run } = duringLand("--once", "40", "41");
    await handOverDuringLand(fx);
    await run.exited;

    expect(run.output()).toContain("── held (1)");
    expect(run.output()).toContain(`(${LONG})\n     release: azelf release 40`);
  });

  it("says a session gone from under the hold is relaunched after the release, not now", () => {
    const pid = Number(
      spawnSync("bash", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim(),
    );
    c = handedOver(pid);

    const r = runDispatcher(c, AUTO);

    expect(r.out).toMatch(SAID);
    expect(r.out).toContain(
      `#40: its session (pid ${pid}) ended without clearing .slice-live — a crash, a restart, or a killed tab. Relaunching it after azelf release 40.`,
    );
    expect(r.out).not.toContain("started #40");
    expect(existsSync(join(c.wt(40), ".slice-interrupted"))).toBe(true);
  });
});
