import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Owner, formatOwner, processStart } from "@/scripts/slice-lock";
import {
  askToDrain,
  drainAsked,
  liveRuns,
  sweepRequests,
  takeDrainBack,
} from "@/scripts/slice-steer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AZELF,
  type Consumer,
  type Dispatcher,
  endConsumer,
  fakeSession,
  git,
  makeConsumer,
  sh,
  startDispatcher,
} from "./fixture";

/**
 * Steering a run that is going, from another process. On consumer-b the only
 * way to slow a run down was to take the ready label off 28 tickets, or to kill
 * it and leave its sessions with nothing to land them.
 */

/** A pid nothing is running under any more. */
const deadPid = (): number =>
  Number(spawnSync("bash", ["-c", "echo $$"], { encoding: "utf8" }).stdout);

/** A claim on `id` as a dispatcher leaves one, in the git dir `dir`. */
const claim = (dir: string, id: string, o: Partial<Owner> = {}) => {
  const lock = join(dir, `azelf-run-${id}.lock`);
  mkdirSync(lock);
  const pid = o.pid ?? process.pid;
  writeFileSync(
    join(lock, "owner"),
    formatOwner({
      pid,
      started: processStart(pid) ?? "Mon Dec 21 10:00:00 2026",
      label: "azelf run",
      since: "2026-12-21T10:00:00.000Z",
      ...o,
    }),
  );
};

describe("the files between a run and a command", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "azelf-steer-")));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const me = (): Owner => ({
    pid: process.pid,
    started: processStart(process.pid) ?? "",
    label: "azelf run",
    since: "2026-12-21T10:00:00.000Z",
  });

  it("liveRuns gives each running holder once with its tickets, the oldest first", () => {
    const parent = process.ppid;
    claim(dir, "100", { label: "azelf run -y", reads: ["drain"] });
    claim(dir, "41", { pid: parent, since: "2026-12-21T09:00:00.000Z" });
    claim(dir, "9", { label: "azelf run -y", reads: ["drain"] });
    claim(dir, "42", { pid: deadPid() });
    // The same pid as a run that is going, and not that run.
    claim(dir, "43", { started: "Mon Dec 21 10:00:00 2020", since: "x" });
    // Half-taken, half-released, and no claims at all.
    mkdirSync(join(dir, "azelf-run-44.lock.take-1-2-0"));
    mkdirSync(join(dir, "azelf-run-45.lock"));
    writeFileSync(join(dir, `azelf-run-${process.pid}.drain`), "x\n");
    mkdirSync(join(dir, "azelf-gates.lock"));

    const runs = liveRuns(dir);

    expect(runs.map((r) => [r.owner.pid, r.ids])).toEqual([
      [parent, ["41"]],
      [process.pid, ["9", "100"]],
    ]);
    expect(runs.map((r) => r.owner.reads)).toEqual([undefined, ["drain"]]);
  });

  it("a request counts for the run it was made for, not for a later one with its pid", () => {
    expect(drainAsked(dir, me())).toBe(false);
    askToDrain(dir, me());
    expect(drainAsked(dir, me())).toBe(true);
    expect(
      drainAsked(dir, { ...me(), started: "Mon Dec 21 10:00:00 2020" }),
    ).toBe(false);
    takeDrainBack(dir, process.pid);
    expect(drainAsked(dir, me())).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("a new run sweeps the requests of runs that are gone, and leaves a live one's", () => {
    const other = { ...me(), pid: process.ppid };
    other.started = processStart(process.ppid) ?? "";
    askToDrain(dir, other);
    askToDrain(dir, { ...me(), pid: deadPid() });
    // An earlier run had this process's pid.
    askToDrain(dir, { ...me(), started: "Mon Dec 21 10:00:00 2020" });

    sweepRequests(dir);

    expect(readdirSync(dir)).toEqual([`azelf-run-${process.ppid}.drain`]);
  });
});

describe("azelf drain", () => {
  let c: Consumer | undefined;
  let running: Dispatcher[] = [];
  afterEach(async () => {
    if (c) await endConsumer(c);
    c = undefined;
    for (const d of running) await d.stop();
    running = [];
  });

  const run = (fx: Consumer, ...args: string[]) => {
    const d = startDispatcher(fx, ["-y", "--interval", "0.5", ...args]);
    running.push(d);
    return d;
  };
  /** `azelf <args…>` from the main checkout, as a person types it. */
  const azelf = (fx: Consumer, ...args: string[]) => {
    const r = spawnSync("bun", [join(AZELF, "bin", "azelf.ts"), ...args], {
      cwd: fx.main,
      encoding: "utf8",
      env: { ...process.env, SLICE_REPO_ROOT: fx.main },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const gitDir = (fx: Consumer) => join(fx.main, ".git");
  const requests = (fx: Consumer) =>
    readdirSync(gitDir(fx)).filter((n) => n.includes(".drain"));
  const count = (d: Dispatcher, text: string) =>
    d.output().split(text).length - 1;
  const rounds = (d: Dispatcher) =>
    d.output().match(/^\[round \d+\] \d+ running/gm)?.length ?? 0;
  const moreRounds = async (d: Dispatcher, n: number) => {
    const want = rounds(d) + n;
    await d.until(
      new RegExp(`(^\\[round \\d+\\] \\d+ running[\\s\\S]*?){${want}}`, "m"),
    );
  };
  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), `${file}\n`);
    git(cwd, "add", file);
    git(cwd, "commit", "-qm", `feat: ${file}`);
  };
  /**
   * The slice says it is done, and its fake session goes: it would outlive the
   * land's request to end, and hold each one up for the five seconds until that
   * is no longer a request.
   */
  const done = async (fx: Consumer, n: number, session?: Dispatcher) => {
    sh(fx.wt(n), "./scripts/slice-done.sh");
    await session?.stop();
  };
  /** What the gate of a test waits for, so a land lasts until the test says. */
  const GATE_WAITS = "until [ -e ../gate-go ]; do sleep 0.1; done";
  const openGate = (fx: Consumer) =>
    writeFileSync(join(fx.root, "gate-go"), "");

  /** #40 has a session and a commit; the other tickets are ready. */
  const wave = (opts: Parameters<typeof makeConsumer>[0] = {}) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      ...opts,
    });
    c = fx;
    for (const id of ["40", "41", "42"]) fx.setTicket(id, {});
    commit(fx.wt(40), "a.txt");
    return fx;
  };

  it("lands what is running, starts nothing, and ends with the list and the command", async () => {
    const fx = wave();
    fx.setTicket("42", { blockedBy: ["41"] });
    const session = fakeSession(fx, 40);
    const d = run(fx, "--max", "1", "40", "41", "42");
    await d.until("[round 1] 1 running · 1 queued · 1 blocked · 3 open — land");

    const r = azelf(fx, "drain");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(
      new RegExp(
        `✓ the running dispatcher \\(pid ${d.pid}, since \\d\\d:\\d\\d\\) starts nothing new from its next round\\.`,
      ),
    );
    expect(r.out).toContain("azelf drain --off takes it back until then");
    await d.until(
      "draining — nothing new starts; #40 goes on, and the run ends when it is done",
    );
    await d.until("1 running · 1 queued · 1 blocked · 3 open — draining\n");
    expect(azelf(fx, "drain").out).toContain("is draining already");
    await moreRounds(d, 2);
    await done(fx, 40, session);

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a.txt");
    expect(out).not.toContain("prepping");
    expect(count(d, "draining — nothing new starts")).toBe(1);
    expect(out).toContain("drained — nothing that has started can go on.\n");
    expect(out).toMatch(
      /── not started \(2\) ─+\n {2}#41 #42\n\n {2}To pick the run up again:\n\n {4}\.\/scripts\/azelf run -y --interval 0\.5 --max 1 41 42\n/,
    );
    // Gone with the claims, and with them the run a command could mean.
    expect(requests(fx)).toEqual([]);
    const none = azelf(fx, "drain");
    expect(none.code).toBe(1);
    expect(none.out).toContain("no azelf run is going in this repo");
  });

  it("holds back the start after a land it arrived during", async () => {
    const fx = wave({ gate: ["bash", "-c", GATE_WAITS] });
    await done(fx, 40);
    const d = run(fx, "--max", "1", "40", "41");
    await d.until("1 marked done — landing one");
    expect(azelf(fx, "drain", "41").code).toBe(0);
    openGate(fx);

    expect(await d.exited).toBe(1);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a.txt");
    expect(d.output()).toContain(
      "[round 1] draining — nothing new starts, and nothing that has started is left to finish",
    );
    expect(d.output()).not.toContain("starting #41");
    expect(d.output()).toMatch(/── not started \(1\) ─+\n {2}#41\n/);
  });

  it("holds back the second new ticket of a round, when it arrives during the prep of the first", async () => {
    const fx = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 500,
      agent: [
        "bash",
        "-c",
        "echo b > b.txt; git add b.txt; git commit -qm 'feat: b'; ./scripts/slice-done.sh",
        "agent",
      ],
      configExtra: `install: ["bash", "-c", ${JSON.stringify(GATE_WAITS)}],`,
    });
    c = fx;
    const d = run(fx, "--auto", "--no-review", "41", "42");
    await d.until("starting #41, #42");
    await d.until("prepping #41");
    expect(azelf(fx, "drain").code).toBe(0);
    openGate(fx);

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain(
      "[round 1] draining — nothing new starts; #41 goes on, and the run ends when it is done",
    );
    expect(d.output()).not.toContain("prepping #42");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: b");
    expect(existsSync(fx.wt(42))).toBe(false);
    expect(d.output()).toMatch(/── not started \(1\) ─+\n {2}#42\n/);
  });

  it("gives a slice sent back after red gates its session", async () => {
    // Red once main's b.txt is under #41's a.txt, until its next session.
    const fx = makeConsumer({
      worktrees: [41],
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      gate: [
        "bash",
        "-c",
        `${GATE_WAITS}; if [ -f a.txt ] && [ -f b.txt ] && [ ! -f more.txt ]; then exit 1; fi`,
      ],
      agent: [
        "bash",
        "-c",
        "echo more > more.txt; git add more.txt; git commit -qm 'fix: more'; ./scripts/slice-done.sh",
        "agent",
      ],
    });
    c = fx;
    commit(fx.wt(41), "a.txt");
    await done(fx, 41);
    commit(fx.main, "b.txt");
    const d = run(fx, "--auto", "--no-review", "--max", "1", "40", "41");
    await d.until("1 marked done — landing one");
    expect(azelf(fx, "drain").code).toBe(0);
    openGate(fx);

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain("#41 goes back to a session, once");
    expect(d.output()).toContain("starting #41\n");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("fix: more");
    expect(d.output()).not.toContain("prepping #40");
    expect(d.output()).toMatch(/── not started \(1\) ─+\n {2}#40\n/);
  });

  it("--off lets the next ticket start", async () => {
    const fx = wave();
    const session = fakeSession(fx, 40);
    const d = run(fx, "--max", "1", "40", "41");
    await d.until("[round 1] 1 running");
    expect(azelf(fx, "drain", "--off").out).toContain(
      "is not draining — nothing to take back",
    );
    azelf(fx, "drain");
    await d.until("— draining\n");
    const r = azelf(fx, "drain", "--off");
    expect(r.code).toBe(0);
    expect(r.out).toContain("starts tickets again from its next round");
    await d.until("no longer draining — tickets are started again");
    await done(fx, 40, session);

    await d.until("prepping #41");
    expect(count(d, "draining — nothing new starts")).toBe(1);
    expect(count(d, "no longer draining")).toBe(1);
    expect(d.output()).not.toContain("drained —");
  });

  it("ends as any run does when all it had has landed", async () => {
    const fx = wave();
    const session = fakeSession(fx, 40);
    const d = run(fx, "40");
    await d.until("[round 1] 1 running");
    azelf(fx, "drain");
    await d.until("— draining\n");
    await done(fx, 40, session);

    expect(await d.exited).toBe(0);
    expect(d.output()).toContain("✓ every ticket closed — plan complete.");
    expect(d.output()).not.toContain("not started");
  });

  it("does not wait for a parked slice, and one command picks up both", async () => {
    const fx = wave({ gate: ["bash", "-c", `${GATE_WAITS}; exit 1`] });
    await done(fx, 40);
    const d = run(fx, "--max", "1", "40", "41");
    await d.until("1 marked done — landing one");
    azelf(fx, "drain");
    openGate(fx);

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(out).not.toContain("prepping");
    expect(out).toMatch(/── not started \(1\) ─+\n {2}#41\n\n── parked \(1\)/);
    expect(count(d, "To pick the run up again")).toBe(1);
    expect(out).toContain("run -y --interval 0.5 --max 1 40 41\n");
  });

  it("waits for a held slice, and not for one that needs a ticket it does not start", async () => {
    const fx = wave({ worktrees: [40, 42] });
    fx.setTicket("42", { blockedBy: ["41"] });
    azelf(fx, "hold", "40", "--by", "alex");
    fakeSession(fx, 42);
    // #42's session is what keeps #41, which is ready, out of the only slot.
    const d = run(fx, "--auto", "--no-review", "--max", "1", "40", "41", "42");
    await d.until("[round 1] 1 running");
    azelf(fx, "drain", "42");
    await d.until("draining — nothing new starts; #40, #42 go on");
    rmSync(join(fx.wt(42), ".slice-live"));
    await d.until("0 running · 1 queued · 1 blocked · 3 open · 1 held");
    await moreRounds(d, 2);
    azelf(fx, "release", "40");

    // Its one commit and no session: finished, under --auto, and it lands.
    expect(await d.exited).toBe(1);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a.txt");
    expect(d.output()).toContain(
      "drained — nothing that has started can go on. #42 has a worktree, but waits for something that does not come in this run.",
    );
    expect(d.output()).toMatch(/── not started \(1\) ─+\n {2}#41\n/);
    expect(d.output()).toContain("--max 1 41 42\n");
  });

  it("lets no child join under --parent", async () => {
    const PARENT = "## Parent\n\n#206\n";
    const fx = wave();
    fx.setTicket("206", { title: "the wave" });
    fx.setTicket("40", { body: PARENT });
    fx.setTicket("41", { body: PARENT, ready: false });
    fakeSession(fx, 40);
    const d = run(fx, "--parent", "206");
    await d.until("[round 1] 1 running");
    azelf(fx, "drain", "40");
    await d.until("— draining\n");
    fx.setTicket("41", { ready: true });
    await moreRounds(d, 3);
    expect(d.output()).not.toContain("#41 joined");

    azelf(fx, "drain", "--off");
    await d.until("#41 joined");
  });

  it("asks for a ticket when two runs are going, and drains only the one that has it", async () => {
    const fx = wave({ worktrees: [40, 42] });
    fakeSession(fx, 40);
    fakeSession(fx, 42);
    const a = run(fx, "40", "41", "--max", "1");
    await a.until("[round 1]");
    const b = run(fx, "42");
    await b.until("[round 1]");

    const both = azelf(fx, "drain");
    expect(both.code).toBe(1);
    expect(both.out).toContain(
      "2 runs are going in this repo — name a ticket of the one you mean:",
    );
    const listed = (id: string, d: Dispatcher, args: string, ids: string) =>
      new RegExp(
        `\\n {4}\\./scripts/azelf drain ${id}\\n {6}azelf run -y --interval 0\\.5 ${args} \\(pid ${d.pid}, since \\d\\d:\\d\\d\\), with ${ids}\\n`,
      );
    expect(both.out).toMatch(listed("40", a, "40 41 --max 1", "#40 #41"));
    expect(both.out).toMatch(listed("42", b, "42", "#42"));
    expect(requests(fx)).toEqual([]);

    const neither = azelf(fx, "drain", "50");
    expect(neither.code).toBe(1);
    expect(neither.out).toContain("no run that is going has #50.");

    expect(azelf(fx, "drain", "42").out).toContain(`(pid ${b.pid}, since`);
    await b.until("— draining\n");
    await moreRounds(a, 2);
    expect(a.output()).not.toContain("draining");
  });

  it("refuses a run whose claim does not say that it reads the request", () => {
    const fx = wave();
    claim(gitDir(fx), "40", { label: "azelf run -y 40" });

    for (const args of [["drain"], ["drain", "40", "--off"]]) {
      const r = azelf(fx, ...args);
      expect(r.code).toBe(1);
      expect(r.out).toContain(
        "was started with an azelf that does not know `drain`, and would never read it. Stop it",
      );
    }
    expect(requests(fx)).toEqual([]);
  });

  it("a request left by a dead run does nothing, also under the pid of this one", async () => {
    const fx = wave();
    const dead = `azelf-run-${deadPid()}.drain`;
    writeFileSync(join(gitDir(fx), dead), "Mon Dec 21 10:00:00 2026\n");
    const session = fakeSession(fx, 40);
    const d = run(fx, "--max", "1", "40", "41");
    await d.until("[round 1] 1 running");
    expect(requests(fx)).toEqual([]);
    writeFileSync(
      join(gitDir(fx), `azelf-run-${d.pid}.drain`),
      "Mon Dec 21 10:00:00 2020\n",
    );
    await moreRounds(d, 2);
    await done(fx, 40, session);

    await d.until("prepping #41");
    expect(d.output()).not.toContain("draining");
  });

  it("refuses more than one ticket, what is no ticket, and --off by itself", () => {
    const fx = wave();
    for (const args of [
      ["run", "--drain", "40", "41"],
      ["drain", "off"],
      ["run", "--off"],
    ]) {
      const r = azelf(fx, ...args);
      expect(r.code, args.join(" ")).toBe(64);
      expect(r.out).not.toContain("reading the plan");
    }
    expect(azelf(fx, "drain", "--of").code).toBe(2);
  });
});
