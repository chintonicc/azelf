import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Owner, formatOwner, processStart } from "@/scripts/slice-lock";
import {
  askFirst,
  askToDrain,
  drainAsked,
  dropRequests,
  liveRuns,
  sweepRequests,
  takeDrainBack,
  takeFirsts,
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
  runDispatcher,
  sh,
  startDispatcher,
  startScript,
} from "./fixture";

/**
 * Steering a run that is going, from another process. On consumer-b the only
 * way to slow a run down was to take the ready label off 28 tickets, or to kill
 * it and leave its sessions with nothing to land them. And one ticket that held
 * up 13 in another repo waited three hours behind five that held up none.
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

  it("takeFirsts reads the requests for this run once, the oldest first", () => {
    const now = Date.now();
    askFirst(dir, me(), ["30"], now + 5);
    askFirst(dir, me(), ["27", "ENG-3"], now);
    // An earlier run had this process's pid; another run is going; and one is
    // still being written.
    askFirst(dir, { ...me(), started: "Mon Dec 21 10:00:00 2020" }, ["1"], 1);
    const other = { ...me(), pid: process.ppid };
    askFirst(dir, other, ["2"], now);
    const half = `azelf-run-${process.pid}.first-${now}-7.7`;
    writeFileSync(join(dir, half), me().started);

    expect(takeFirsts(dir, me())).toEqual([["27", "ENG-3"], ["30"]]);
    expect(takeFirsts(dir, me())).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(
      [half, `azelf-run-${process.ppid}.first-${now}-${process.pid}`].sort(),
    );
  });

  it("a run takes its requests with it, and a new one sweeps those of the dead", () => {
    const other = { ...me(), pid: process.ppid };
    other.started = processStart(process.ppid) ?? "";
    askFirst(dir, other, ["2"], 5);
    askFirst(dir, { ...me(), pid: deadPid() }, ["1"]);
    askFirst(dir, { ...me(), started: "Mon Dec 21 10:00:00 2020" }, ["1"]);

    sweepRequests(dir);
    const theirs = `azelf-run-${process.ppid}.first-5-${process.pid}`;
    expect(readdirSync(dir)).toEqual([theirs]);

    askFirst(dir, me(), ["1"]);
    askToDrain(dir, me());
    dropRequests(dir, process.pid);
    expect(readdirSync(dir)).toEqual([theirs]);
  });
});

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
  readdirSync(gitDir(fx)).filter((n) => /\.(drain|first)/.test(n));
/** The tickets a run started, in that order. */
const started = (d: Dispatcher) =>
  [...d.output().matchAll(/^ {2}prepping #(\d+)/gm)].map((m) => m[1]);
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
const openGate = (fx: Consumer) => writeFileSync(join(fx.root, "gate-go"), "");

/** A session that commits what its ticket's branch is called, and says done. */
const AGENT = [
  "bash",
  "-c",
  'f=$(git branch --show-current | tr / -).txt; echo x > $f; git add $f; git commit -qm "feat: $f"; ./scripts/slice-done.sh',
  "agent",
];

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

describe("azelf drain", () => {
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
        "was started with an azelf that does not know `drain`, and would never read it. Stop it (./scripts/azelf stop 40) and start it again",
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

describe("azelf first", () => {
  it("gives the next free slot to the ticket, before one that is earlier in the plan", async () => {
    const fx = wave();
    const session = fakeSession(fx, 40);
    const d = run(fx, "--max", "1", "40", "41", "42");
    await d.until("[round 1] 1 running · 2 queued");

    const r = azelf(fx, "first", "42");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(
      new RegExp(
        `✓ the running dispatcher \\(pid ${d.pid}, since \\d\\d:\\d\\d\\) takes #42 first from now on\\.`,
      ),
    );
    await d.until("] #42 goes first\n");
    await moreRounds(d, 2);
    expect(requests(fx)).toEqual([]);
    // Nothing starts or ends for it: the slot is taken.
    expect(started(d)).toEqual([]);
    await done(fx, 40, session);

    await d.until("prepping #42");
    expect(started(d)).toEqual(["42"]);
    expect(count(d, "goes first")).toBe(1);
  });

  it("moves its open blockers up with it, however deep, and in the order given", async () => {
    const fx = wave({ launch: true, startingGraceMs: 500, agent: AGENT });
    fx.setTicket("43", { blockedBy: ["42"] });
    fx.setTicket("44", { blockedBy: ["43"] });
    fx.setTicket("45", {});
    const session = fakeSession(fx, 40);
    const d = run(
      fx,
      ...["--auto", "--no-review", "--max", "1"],
      ...["40", "41", "42", "43", "44", "45"],
    );
    await d.until("[round 1] 1 running");
    azelf(fx, "first", "44", "45");
    await d.until("] #45 goes first\n");
    expect(d.output()).toContain(
      "] #44 goes first, after #42, #43, which block it\n",
    );
    await done(fx, 40, session);

    expect(await d.exited).toBe(0);
    expect(started(d)).toEqual(["42", "43", "44", "45", "41"]);
  });

  it("starts a slice that has a worktree before it", async () => {
    const fx = wave({ worktrees: [40, 41] });
    const session = fakeSession(fx, 40);
    const d = run(fx, "--max", "1", "40", "41", "42");
    await d.until("[round 1] 1 running · 2 queued");
    azelf(fx, "first", "42");
    await d.until("] #42 goes first\n");
    await done(fx, 40, session);

    await d.until("prepping #41");
    expect(started(d)).toEqual(["41"]);
  });

  it("lands it first of two that are done, also when it comes during a land", async () => {
    const fx = wave({
      worktrees: [40, 41, 42],
      gate: ["bash", "-c", GATE_WAITS],
    });
    commit(fx.wt(41), "b.txt");
    commit(fx.wt(42), "c.txt");
    for (const n of [40, 41, 42]) await done(fx, n);
    const d = run(fx, "40", "41", "42");
    await d.until("3 marked done — landing one");
    azelf(fx, "first", "42");
    openGate(fx);

    expect(await d.exited).toBe(0);
    expect(d.output()).toContain(
      "[round 1] #42 goes first — it has started already, so it lands before the others that are done",
    );
    expect(git(fx.main, "log", "-3", "--format=%s").split("\n")).toEqual([
      "feat: b.txt",
      "feat: c.txt",
      "feat: a.txt",
    ]);
  });

  it("is read before the land of a round is chosen", async () => {
    const fx = wave({ worktrees: [40, 41, 42] });
    commit(fx.wt(41), "b.txt");
    commit(fx.wt(42), "c.txt");
    fakeSession(fx, 40);
    // No slot is free, so neither is started before it is done.
    const d = run(fx, "--max", "1", "40", "41", "42");
    await d.until("[round 1] 1 running");
    // The next round waits at its first read of the tracker, until all three
    // are there: the round that is still going is long over by then.
    fx.trackerHeld("get");
    await new Promise((r) => setTimeout(r, 1_500));
    await done(fx, 41);
    await done(fx, 42);
    azelf(fx, "first", "42");
    fx.trackerHeld(false);

    await d.until("landing #41");
    expect(
      [...d.output().matchAll(/landing #(\d+)/g)].map((m) => m[1]),
    ).toEqual(["42", "41"]);
  });

  it("keeps the order in the resume command, under a drain too", async () => {
    const fx = wave();
    fx.setTicket("42", { blockedBy: ["41"] });
    const session = fakeSession(fx, 40);
    const d = run(fx, "--max", "1", "40", "41", "42", "43");
    await d.until("[round 1] 1 running");
    azelf(fx, "drain");
    await d.until("— draining\n");
    azelf(fx, "first", "43", "42");
    await d.until(
      "] #42 goes first, after #41, which blocks it, but it is not started while the run drains\n  #41 is not started while the run drains\n",
    );
    await done(fx, 40, session);

    expect(await d.exited).toBe(1);
    expect(d.output()).toMatch(
      /── not started \(3\) ─+\n {2}#43 #41 #42\n\n {2}To pick the run up again:\n\n {4}\.\/scripts\/azelf run -y --interval 0\.5 --max 1 43 41 42\n/,
    );
  });

  it("has the order in the resume command when it comes just before the run is stopped", async () => {
    const fx = wave();
    fakeSession(fx, 40);
    const d = startDispatcher(
      fx,
      ["-y", "--interval", "600", "--max", "1"].concat("40", "41", "42"),
    );
    running.push(d);
    await d.until("[round 1] 1 running");
    azelf(fx, "first", "42");
    expect(d.output()).not.toContain("goes first");

    expect(await d.stop()).toBe(143);
    expect(d.output()).toContain("#42 goes first");
    expect(d.output()).toContain("--max 1 42 40 41\n");
    expect(requests(fx)).toEqual([]);
  });

  it("has the order in the command of a stop over a broken base, when it comes during that land", async () => {
    const fx = wave({
      gate: ["bash", "-c", GATE_WAITS],
      configExtra: 'afterLand: ["false"],',
    });
    await done(fx, 40);
    const d = run(fx, "40", "41", "42");
    await d.until("1 marked done — landing one");
    expect(azelf(fx, "first", "42").code).toBe(0);
    openGate(fx);

    expect(await d.exited).toBe(1);
    // Said before the command, and the command is there once.
    expect(d.output()).toMatch(
      /\[round 1\] #42 goes first\n\n {2}stopping: #40 landed, and afterLand failed after it\.[^\n]*\n\n {4}\.\/scripts\/azelf run -y --interval 0\.5 42 41\n/,
    );
    expect(count(d, "/scripts/azelf run ")).toBe(1);
    expect(requests(fx)).toEqual([]);
  });

  it("gets a slot under --once too, and one that comes too late for it is in the command", async () => {
    const fx = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 500,
      agent: AGENT,
      configExtra: `install: ["bash", "-c", ${JSON.stringify(
        `echo x >> ../installs; until [ "$(cat ../gate-go 2>/dev/null | wc -l)" -ge "$(wc -l < ../installs)" ]; do sleep 0.1; done`,
      )}],`,
    });
    c = fx;
    const go = (lines: number) =>
      writeFileSync(join(fx.root, "gate-go"), "x\n".repeat(lines));
    const d = run(
      fx,
      ...["--once", "--no-review", "--max", "2"],
      ...["41", "42", "43", "44"],
    );
    await d.until("starting #41, #42");
    await d.until("prepping #41");
    azelf(fx, "first", "43");
    go(1);
    await d.until("[round 1] #43 goes first\n[round 1] starting #43 next\n");
    await d.until("prepping #43");
    // Both slots are given out by now.
    azelf(fx, "first", "44");
    go(2);

    expect(await d.exited).toBe(0);
    expect(started(d)).toEqual(["41", "43"]);
    expect(d.output()).toMatch(
      /--once: stopping here\.\n[\s\S]*\[round 1\] #44 goes first\n\n {2}To pick the run up again:\n\n {4}\.\/scripts\/azelf run -y --interval 0\.5 --no-review --max 2 44 43 41 42\n/,
    );
  });

  it("says that a slice waits for the DB lock", async () => {
    const fx = wave({ worktrees: [40, 41], lockPaths: ["db"] });
    sh(fx.wt(40), "./scripts/db-lock.sh claim");
    sh(fx.wt(41), "! ./scripts/db-lock.sh claim");
    fakeSession(fx, 40);
    const d = run(fx, "40", "41");
    await d.until("[round 1] 1 running");
    azelf(fx, "first", "41");
    await d.until("] #41 goes first, but it waits for the DB lock\n");
  });

  it("says that a paused ticket is paused, and starts the next one", async () => {
    const fx = wave();
    fx.setTicket("43", { blockedBy: ["42"] });
    const session = fakeSession(fx, 40);
    const d = run(fx, "--max", "1", "40", "41", "42", "43");
    await d.until("[round 1] 1 running");
    fx.setTicket("42", { ready: false });
    await d.until("#42 is paused");
    azelf(fx, "first", "42");
    await d.until(
      "] #42 goes first, but it is paused — no longer labelled ready\n",
    );
    // As a blocker that moves up with another ticket, too.
    azelf(fx, "first", "43");
    await d.until(
      "] #43 goes first, after #42, which blocks it\n  #42 is paused — no longer labelled ready\n",
    );
    await done(fx, 40, session);

    await d.until("prepping #41");
    expect(started(d)).toEqual(["41"]);
  });

  it("says what else a ticket waits for: a person, another repo, one outside the run", async () => {
    const fx = wave({ configExtra: 'humanLabel: "human",' });
    fx.setTicket("41", { labels: ["human"] });
    fx.setTicket("42", { blockedBy: ["other/repo#8", "50"] });
    fx.setTicket("50", { labels: ["human"], ready: false });
    fakeSession(fx, 40);
    const d = run(fx, "40", "41", "42");
    await d.until("[round 1] 1 running");
    azelf(fx, "first", "41", "42");

    await d.until(
      "] #41 goes first, but it waits on a human — labelled human\n",
    );
    await d.until(
      "] #42 goes first, but it waits for other/repo#8 in another repo, and it waits for #50 outside this run, which waits on a human\n",
    );
    await moreRounds(d, 2);
    expect(started(d)).toEqual([]);
  });

  it("is next in the exclusiveLockLabel group, and does not take the slot of the one in flight", async () => {
    const fx = wave({
      worktrees: [40, 41],
      lockPaths: ["db"],
      configExtra: 'exclusiveLockLabel: "db",',
      launch: true,
      startingGraceMs: 500,
      agent: AGENT,
    });
    for (const id of ["40", "41", "42", "43"]) {
      fx.setTicket(id, { labels: ["db"] });
    }
    const session = fakeSession(fx, 40);
    // Slots enough: only the label holds them back. #41 has a worktree as well.
    const d = run(
      fx,
      ...["--auto", "--no-review", "--max", "4"],
      ...["40", "41", "42", "43"],
    );
    await d.until("[round 1] 1 running");
    azelf(fx, "first", "43", "41");
    await d.until(
      "] #41 goes first, but it waits for #40 — [db] tickets run one at a time\n",
    );
    await moreRounds(d, 2);
    expect(started(d)).toEqual([]);
    await done(fx, 40, session);

    expect(await d.exited).toBe(0);
    expect(started(d)).toEqual(["41", "43", "42"]);
  });

  it("gets a slot that is still free, when it comes during the prep of another ticket", async () => {
    const fx = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 500,
      agent: AGENT,
      configExtra: `install: ["bash", "-c", ${JSON.stringify(GATE_WAITS)}],`,
    });
    c = fx;
    const d = run(
      fx,
      ...["--auto", "--no-review", "--max", "2"],
      ...["41", "42", "43"],
    );
    await d.until("starting #41, #42");
    await d.until("prepping #41");
    azelf(fx, "first", "43");
    openGate(fx);

    expect(await d.exited).toBe(0);
    expect(d.output()).toContain(
      "[round 1] #43 goes first\n[round 1] starting #43 next\n",
    );
    expect(started(d)).toEqual(["41", "43", "42"]);
  });

  it("says that a ticket has landed already", async () => {
    const fx = wave({ worktrees: [40, 41] });
    await done(fx, 40);
    fakeSession(fx, 41);
    const d = run(fx, "40", "41");
    await d.until("[round 2] 1 running");
    expect(azelf(fx, "first", "40").code).toBe(0);
    await d.until("] #40 is closed already — nothing to move\n");
  });

  it("refuses a ticket that no run has, and tickets of two runs", () => {
    const fx = wave();
    const reads = ["drain", "first"];
    claim(gitDir(fx), "40", { label: "azelf run 40 41", reads });
    claim(gitDir(fx), "41", { label: "azelf run 40 41", reads });
    claim(gitDir(fx), "42", {
      pid: process.ppid,
      since: "2026-12-21T11:00:00.000Z",
      label: "azelf run 42",
      reads,
    });

    // One ticket too many, and nothing is moved.
    const nobodys = azelf(fx, "first", "41", "50");
    expect(nobodys.code).toBe(1);
    expect(nobodys.out).toMatch(
      /no run that is going has #50\. There are these:\n\n {4}\.\/scripts\/azelf first 41\n {6}azelf run 40 41 \(pid \d+, since \d\d:\d\d\), with #40 #41\n\n {4}azelf run 42 \(pid \d+, since \d\d:\d\d\), with #42\n/,
    );

    const two = azelf(fx, "first", "42", "41", "40");
    expect(two.code).toBe(1);
    expect(two.out).toContain(
      "#42, #41, #40 are in 2 different runs — name the tickets of one at a time:",
    );
    expect(two.out).toContain("\n    ./scripts/azelf first 41 40\n");
    expect(two.out).toContain("\n    ./scripts/azelf first 42\n");
    expect(requests(fx)).toEqual([]);
  });

  it("refuses a run that does not read it, no run at all, and what is no ticket", () => {
    const fx = wave();
    const none = azelf(fx, "first", "40");
    expect(none.code).toBe(1);
    expect(none.out).toContain("no azelf run is going in this repo");

    // One from before this command, which knows `drain` only.
    claim(gitDir(fx), "40", { label: "azelf run -y 40", reads: ["drain"] });
    const r = azelf(fx, "first", "40");
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "was started with an azelf that does not know `first`, and would never read it. Stop it",
    );
    expect(requests(fx)).toEqual([]);

    expect(azelf(fx, "first").code).toBe(2);
    expect(azelf(fx, "first", "40", "--off").code).toBe(2);
    expect(azelf(fx, "first", "x").code).toBe(64);
    expect(azelf(fx, "run", "--first").code).toBe(64);
  });
});

/**
 * The same three hours, with nobody watching: ticket A in the app repo waited for
 * B in the backend repo, B for C, and C had no blocker of its own.
 */
describe("a ticket that another repo waits for", () => {
  /** #41, #42, … are ready; nothing has a worktree. */
  const plan = (opts: Parameters<typeof makeConsumer>[0] = {}) => {
    const fx = makeConsumer({
      remote: true,
      agent: ["true"],
      blocking: true,
      ...opts,
    });
    c = fx;
    for (const id of ["41", "42", "43"]) fx.setTicket(id, {});
    return fx;
  };
  /** `id` waits for `blockedBy`. Not ready: another repo's never is one of ours. */
  const waits = (fx: Consumer, id: string, ...blockedBy: string[]) =>
    fx.setTicket(id, { blockedBy, ready: false });
  /** One round with one slot: which ticket gets it, and what the run said. */
  const oneRound = (fx: Consumer, ...args: string[]) => {
    const r = runDispatcher(fx, ["-y", "--once", "--max", "1", ...args]);
    return {
      ...r,
      started: [...r.out.matchAll(/^ {2}prepping #(\d+)/gm)].map((m) => m[1]),
    };
  };
  const asked = (fx: Consumer) =>
    readFileSync(join(fx.root, "blocking-asked"), "utf8").trim().split("\n");
  /** The tickets of the plan and their waves, without what is said below them. */
  const tree = (out: string) => out.match(/^ {2}wave [\s\S]*? can never help/m);

  it("starts before one that is earlier in the plan", () => {
    const fx = plan();
    waits(fx, "acme/app#7", "42");
    const r = oneRound(fx, "41", "42");
    expect(r.started, r.ending).toEqual(["42"]);
    expect(r.out).toContain(
      "  #42 goes first — acme/app#7 in another repo waits for it\n",
    );
    expect(asked(fx)).toEqual(["41", "42"]);
  });

  it("starts after the tickets it waits for itself: C, then B, then the rest", async () => {
    const fx = plan({ launch: true, startingGraceMs: 500, agent: AGENT });
    fx.setTicket("42", { blockedBy: ["43"] });
    waits(fx, "acme/app#7", "42");
    const d = run(
      fx,
      ...["--auto", "--no-review", "--max", "1", "41", "42", "43"],
    );
    expect(await d.exited).toBe(0);
    expect(started(d)).toEqual(["43", "42", "41"]);
    expect(d.output()).toContain(
      "  #42 goes first, after #43, which blocks it — acme/app#7 in another repo waits for it\n",
    );
    // Once, when the plan was read, however many rounds there were.
    expect(asked(fx)).toEqual(["41", "42", "43"]);
    expect(count(d, "goes first")).toBe(1);
  });

  it("changes nothing for a closed ticket there, or for an open one of this repo", () => {
    const fx = plan();
    waits(fx, "acme/app#7", "42");
    fx.setTicket("acme/app#7", { state: "closed" });
    waits(fx, "50", "42");
    fx.setTicket("43", { blockedBy: ["42"] });
    const r = oneRound(fx, "41", "42", "43");
    expect(r.started, r.ending).toEqual(["41"]);
    expect(r.out).not.toContain("goes first");
  });

  it("keeps today's order with a tracker that has no such method", () => {
    const fx = plan({ blocking: undefined });
    waits(fx, "acme/app#7", "42");
    const r = oneRound(fx, "41", "42");
    expect(r.started, r.ending).toEqual(["41"]);
    expect(r.out).not.toContain("goes first");
    expect(r.out).not.toContain("another repo");
  });

  it("keeps today's order when the call fails, and says so once", () => {
    const fx = plan();
    for (const id of ["41", "42"]) fx.setTicket(id, { unreadable: true });
    waits(fx, "acme/app#7", "42");
    const r = oneRound(fx, "41", "42");
    expect(r.started, r.ending).toEqual(["41"]);
    expect(r.out).toContain(
      "\n  ⚠ couldn't read from Fake whether another repo waits for #41, #42 — they keep their place in the order: HTTP 404: Not Found\n",
    );
    expect(r.out.split("couldn't read").length - 1).toBe(1);
  });

  it("uses the answers it has when one fails", () => {
    const fx = plan();
    fx.setTicket("41", { unreadable: true });
    waits(fx, "acme/app#7", "43");
    const r = oneRound(fx, "41", "42", "43");
    expect(r.started, r.ending).toEqual(["43"]);
    expect(r.out).toContain("waits for #41 — it keeps its place in the order:");
  });

  it("asks no further once the tracker cannot be reached", () => {
    const fx = plan({ blocking: "down" });
    waits(fx, "acme/app#7", "42");
    const r = oneRound(fx, "41", "42", "43");
    expect(r.started, r.ending).toEqual(["41"]);
    expect(r.out).toContain("waits for #41, #42, #43 — they keep their place");
    expect(asked(fx)).toEqual(["41"]);
  });

  it("is named by --plan with who waits, several in the plan's order, and the waves stay", () => {
    const fx = plan();
    fx.setTicket("44", { state: "closed" });
    fx.setTicket("42", { blockedBy: ["41"] });
    const args = ["--plan", "43", "42", "41", "44"];
    const before = runDispatcher(fx, args);
    expect(before.code, before.ending).toBe(0);
    expect(before.out).not.toContain("goes first");

    waits(fx, "acme/app#7", "42");
    waits(fx, "acme/web#8", "42", "43");
    const r = runDispatcher(fx, args);
    expect(r.code, r.ending).toBe(0);
    expect(r.out).toContain(
      "can never help\n\n  #43 goes first — acme/web#8 in another repo waits for it\n  #42 goes first, after #41, which blocks it — acme/app#7, acme/web#8 in another repo wait for it\n",
    );
    expect(tree(before.out)).not.toBeNull();
    expect(tree(r.out)?.[0]).toBe(tree(before.out)?.[0]);
    // Not for the closed one.
    expect(asked(fx)).not.toContain("44");
  });

  it("does not go before a slice that has a worktree", () => {
    const fx = plan({ worktrees: [41] });
    waits(fx, "acme/app#7", "42");
    const r = oneRound(fx, "41", "42");
    expect(r.started, r.ending).toEqual(["41"]);
  });

  it("does not take the exclusiveLockLabel slot from the one in flight, and --plan clears no marker", async () => {
    const fx = plan({
      worktrees: [41, 42],
      lockPaths: ["db"],
      configExtra: 'exclusiveLockLabel: "db",',
    });
    for (const id of ["41", "42"]) fx.setTicket(id, { labels: ["db"] });
    waits(fx, "acme/app#7", "42");
    const marker = join(fx.wt(41), ".slice-live");
    writeFileSync(marker, `${deadPid()}\n`);
    const r = runDispatcher(fx, ["--plan", "41", "42"]);
    expect(r.out).toContain("#42, #41 carry [db]");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    fakeSession(fx, 41);
    const d = run(fx, "--max", "2", "41", "42");
    await moreRounds(d, 1);
    await d.until("one at a time: #41 in flight; waiting on it: #42");
    expect(started(d)).toEqual([]);
  });

  it("goes to the front when it joins under --parent, behind what azelf first moved", async () => {
    const PARENT = "## Parent\n\n#206\n";
    const fx = wave({ blocking: true });
    fx.setTicket("206", { title: "the wave" });
    for (const id of ["40", "41", "42"]) fx.setTicket(id, { body: PARENT });
    for (const id of ["43", "44", "45"]) {
      fx.setTicket(id, { body: PARENT, ready: false });
    }
    fx.setTicket("44", { blockedBy: ["43", "45"] });
    waits(fx, "acme/app#7", "44");
    const session = fakeSession(fx, 40);
    const d = run(fx, "--max", "1", "--parent", "206");
    await d.until("[round 1] 1 running");
    azelf(fx, "first", "42");
    await d.until("] #42 goes first\n");
    fx.setTicket("44", { ready: true });
    await d.until(
      "  #44 goes right behind #42 (azelf first) — acme/app#7 in another repo waits for it\n",
    );
    // Its blocker joins later, and goes before it.
    fx.setTicket("43", { ready: true });
    await d.until(
      "  #44 goes right behind #42 (azelf first), after #43, which blocks it — acme/app#7 in another repo waits for it\n",
    );
    // Moved by hand as well, and a blocker that joins after that goes before it.
    azelf(fx, "first", "44");
    await d.until("] #44 goes first, after #43, which blocks it, but it waits");
    fx.setTicket("45", { ready: true });
    await d.until(
      "  #44 goes first, after #43, #45, which block it — acme/app#7 in another repo waits for it\n",
    );
    expect(asked(fx).sort()).toEqual(["40", "41", "42", "43", "44", "45"]);
    azelf(fx, "drain");
    await d.until("— draining\n");
    await done(fx, 40, session);

    expect(await d.exited).toBe(1);
    expect(d.output()).toMatch(
      /── not started \(5\) ─+\n {2}#43 #45 #44 #42 #41\n/,
    );
  });
});

describe("azelf stop", () => {
  const claims = (fx: Consumer) =>
    readdirSync(gitDir(fx)).filter((n) => n.startsWith("azelf-run-"));

  it("ends a run that a script left in the background, with the normal ending and 130", async () => {
    const fx = wave();
    fakeSession(fx, 40);
    // Started with `&` by a shell without a terminal, as a session does it. The
    // pid that shell knows is the wrapper's.
    const d = startScript(
      fx.main,
      `export SLICE_REPO_ROOT='${fx.main}'
bun '${join(AZELF, "bin", "azelf.ts")}' run -y --interval 600 --max 1 40 41 &
echo "wrapper $!"
wait $! || echo "exit $?"`,
    );
    running.push(d);
    await d.until("[round 1] 1 running");
    expect(claims(fx)).toEqual(["azelf-run-40.lock", "azelf-run-41.lock"]);
    const wrapper = /^wrapper (\d+)$/m.exec(d.output())?.[1];

    const r = azelf(fx, "stop");
    expect(r.code).toBe(0);
    const [, pid] =
      /✓ told this run to stop: azelf run -y --interval 600 --max 1 40 41 \(pid (\d+), since \d\d:\d\d\), with #40 #41\n/.exec(
        r.out,
      ) ?? [];
    expect(pid).toBeDefined();
    expect(pid).not.toBe(wrapper);
    expect(r.out).toContain("a gate or a land in progress");
    expect(r.out).toContain("ends with the command that picks it up again");
    expect(r.out).toContain(
      "Its sessions keep running, and nothing lands them",
    );

    await d.exited;
    expect(d.output()).toContain("SIGINT — stopping after this round.");
    expect(d.output()).toContain(
      "To pick the run up again:\n\n    ./scripts/azelf run -y --interval 600 --max 1 40 41\n",
    );
    expect(d.output()).toContain("\nexit 130\n");
    expect(claims(fx)).toEqual([]);
    // The session is still there, and there is no run left to stop.
    expect(existsSync(join(fx.wt(40), ".slice-live"))).toBe(true);
    const none = azelf(fx, "stop");
    expect(none.code).toBe(1);
    expect(none.out).toContain("no azelf run is going in this repo");
  });

  it("lets a land in progress finish, also when it is asked twice", async () => {
    const fx = wave({ gate: ["bash", "-c", GATE_WAITS] });
    await done(fx, 40);
    const d = run(fx, "--max", "1", "40", "41");
    await d.until("1 marked done — landing one");
    // Drained first, so the round opens nothing in the slot the land frees.
    azelf(fx, "drain");
    for (const _ of [1, 2]) expect(azelf(fx, "stop").code).toBe(0);
    openGate(fx);

    expect(await d.exited).toBe(130);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a.txt");
    expect(started(d)).toEqual([]);
    expect(d.output()).toContain("--max 1 41\n");
    expect(claims(fx)).toEqual([]);
  });

  it("asks for a ticket when two runs are going, and ends only the one that has it", async () => {
    const fx = wave({ worktrees: [40, 42] });
    fakeSession(fx, 40);
    fakeSession(fx, 42);
    const a = run(fx, "40", "41", "--max", "1");
    await a.until("[round 1]");
    const b = run(fx, "42");
    await b.until("[round 1]");

    const both = azelf(fx, "stop");
    expect(both.code).toBe(1);
    expect(both.out).toContain(
      "2 runs are going in this repo — name a ticket of the one you mean:",
    );
    expect(both.out).toContain("\n    ./scripts/azelf stop 40\n");
    expect(both.out).toContain("\n    ./scripts/azelf stop 42\n");
    await moreRounds(a, 2);
    await moreRounds(b, 2);

    expect(azelf(fx, "stop", "42").out).toContain(`(pid ${b.pid}, since`);
    expect(await b.exited).toBe(130);
    await moreRounds(a, 2);
    expect(a.output()).not.toContain("SIGINT");
    expect(claims(fx)).toEqual(["azelf-run-40.lock", "azelf-run-41.lock"]);
  });

  it("stops a run whose claim says nothing about what it reads", async () => {
    const fx = wave();
    const old = spawn("sleep", ["60"], { stdio: "ignore" });
    const ended = new Promise((r) => old.on("exit", (_, sig) => r(sig)));
    claim(gitDir(fx), "40", { pid: old.pid, label: "azelf run -y 40" });

    const r = azelf(fx, "stop", "40");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`azelf run -y 40 (pid ${old.pid}, since`);
    expect(await ended).toBe("SIGINT");
  });

  it("refuses a ticket no run has, more than one, and what is no ticket", () => {
    const fx = wave();
    // This process: a signal would end the test.
    claim(gitDir(fx), "40", { label: "azelf run -y 40" });
    const nobodys = azelf(fx, "stop", "50");
    expect(nobodys.code).toBe(1);
    expect(nobodys.out).toContain(
      "no run that is going has #50. There is this one:\n\n    ./scripts/azelf stop 40\n",
    );
    expect(azelf(fx, "stop", "40", "41").code).toBe(2);
    expect(azelf(fx, "stop", "--off").code).toBe(2);
    expect(azelf(fx, "stop", "x").code).toBe(64);
    expect(azelf(fx, "run", "--stop", "40", "41").code).toBe(64);
  });
});
