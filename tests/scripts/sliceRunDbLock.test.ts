import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  type Consumer,
  type Dispatcher,
  asleepSession,
  commitIn,
  endConsumer,
  fakeSession,
  git,
  idleProcess,
  makeConsumer,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import { endAfterEach, sessions } from "./runFixture";
import { jsonl, line } from "./transcripts";

/**
 * The DB lock in a run: what the run says about it, and the slices that wait.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * The DB lock block follows the round line's rule: printed when it changes or
 * on the heartbeat, plus one "DB lock free" when a held lock goes. #44 holds
 * the lock from its own worktree while #40's session keeps the run going.
 */
describe("the DB lock block", () => {
  const holding = () => {
    c = makeConsumer({ lockPaths: ["db"], worktrees: [40, 44] });
    sessions.push(fakeSession(c, 40));
    return c;
  };
  const start = (fx: Consumer) =>
    startDispatcher(fx, ["-y", "--interval", "1", "40"], {
      env: { SLICE_HEARTBEAT_SECONDS: "6" },
    });
  const count = (text: string, s: string) => text.split(s).length - 1;
  const roundOf = (text: string, s: string) =>
    Number(text.match(new RegExp(`\\[round (\\d+)\\] ${s}`))?.[1]);

  it("is printed once while the same holder keeps it, and the free once", async () => {
    const fx = holding();
    sh(fx.wt(44), "./scripts/db-lock.sh claim");
    d = start(fx);
    await d.until("DB lock held by:");
    // About four rounds with the same holder: still one block.
    await new Promise((r) => setTimeout(r, 4_500));
    expect(count(d.output(), "DB lock held by:")).toBe(1);
    expect(d.output()).toContain("ticket/44, holds the DB lock since");

    sh(fx.wt(44), "./scripts/db-lock.sh release");
    await d.until("DB lock free");
    await new Promise((r) => setTimeout(r, 2_500));
    const out = d.output();
    expect(count(out, "DB lock held by:")).toBe(1);
    expect(count(out, "DB lock free")).toBe(1);
    expect(
      roundOf(out, "DB lock free") - roundOf(out, "DB lock held by:"),
    ).toBeGreaterThanOrEqual(3);
  });

  it("is printed again when the lock is claimed again after it freed", async () => {
    const fx = holding();
    sh(fx.wt(44), "./scripts/db-lock.sh claim");
    d = start(fx);
    await d.until("DB lock held by:");
    sh(fx.wt(44), "./scripts/db-lock.sh release");
    await d.until("DB lock free");
    sh(fx.wt(44), "./scripts/db-lock.sh claim");
    await d.until(/DB lock free[\s\S]*DB lock held by:/);

    expect(count(d.output(), "DB lock held by:")).toBe(2);
    expect(count(d.output(), "DB lock free")).toBe(1);
  });

  it("is never said free when it was never held", async () => {
    const fx = holding();
    d = start(fx);
    await d.until("[round 1] 1 running");
    await new Promise((r) => setTimeout(r, 2_500));
    // The header says "DB lock: free"; no round says anything about it.
    expect(d.output()).not.toMatch(/\[round \d+\] DB lock/);
  });
});

/**
 * A slice refused the DB lock ends its turn, and an agent in a REPL can do no
 * more: its process stays, so the session stays live and the dispatcher never
 * relaunched it. On consumer-a one waited twelve hours on a free lock. #44
 * holds the lock from its worktree; #40's real session claims, is refused,
 * and its agent then idles as a REPL would, until something ends it.
 */
describe("a session waiting on a lock that frees", () => {
  const waitFor = async (what: string, ok: () => boolean) => {
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!ok()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  let agentIdle: ReturnType<typeof idleProcess> | undefined;
  afterEach(() => {
    agentIdle?.end();
    agentIdle = undefined;
  });

  /**
   * The first session commits the part that needs no lock, claims, is
   * refused and idles; `idle` is what it does then. A later session records
   * its prompt, commits the rest and exits 0, as a finished slice does.
   */
  const waiting = (
    idle?: string,
    more: Partial<Parameters<typeof makeConsumer>[0]> = {},
  ) => {
    agentIdle = idleProcess(idle);
    const agent = `if [ -e ../first ]; then printf "%s\\n" "$1" > ../relaunched; echo b > b.txt; git add b.txt; git commit -qm "feat: b"; else touch ../first; echo a > a.txt; git add a.txt; git commit -qm "feat: a"; ./scripts/db-lock.sh claim; exec ${agentIdle.command}; fi`;
    const fx = makeConsumer({
      lockPaths: ["db"],
      worktrees: [40, 44],
      remote: true,
      agent: ["bash", "-c", agent, "agent"],
      launch: true,
      // The relaunched session is over within a round or so, and its land
      // waits for the window to end.
      startingGraceMs: 1_000,
      ...more,
    });
    c = fx;
    sh(fx.wt(44), "./scripts/db-lock.sh claim");
    return fx;
  };
  const idling = () => agentIdle?.running();
  const WAITING = "waiting for it: #40 — relaunched when it frees";
  const ENDING =
    /#40: the DB lock is free — ending its session, which has waited on it since \d\d:\d\d, to start it again\n {4}ended the agent in that tab — the session exits and the tab closes\./;

  it("ends the session once the lock is free and it is quiet, and starts it again", async () => {
    const fx = waiting();
    d = startDispatcher(fx, [
      "--auto",
      "--no-review",
      "-y",
      "--interval",
      "1",
      "40",
    ]);
    await d.until(WAITING);
    expect(idling()).toBe(true);

    sh(fx.wt(44), "./scripts/db-lock.sh release");
    await d.until(ENDING);
    expect(idling()).toBe(false);
    // Not on the round the lock freed: two quiet rounds after it, each of
    // which ends on its round line.
    const out = d.output();
    const between = out.slice(out.indexOf("DB lock free"), out.search(ENDING));
    expect(between.match(/\[round \d+\] \d+ running/g)?.length).toBe(2);

    await waitFor("the relaunched session", () =>
      existsSync(join(fx.root, "relaunched")),
    );
    // Not landed as half a ticket when its first session ended: the commit
    // the lock wait left is under the one the new session made.
    await waitFor(
      "the land",
      () => git(fx.main, "log", "-1", "--format=%s") === "feat: b",
    );
    expect(git(fx.main, "log", "-2", "--format=%s")).toBe("feat: b\nfeat: a");
    expect(readFileSync(join(fx.root, "relaunched"), "utf8")).toContain(
      "already has work from an earlier session of this ticket",
    );
  });

  it("leaves a held slice's session alone, and wakes it after the release", async () => {
    const fx = waiting();
    d = startDispatcher(fx, [
      "--auto",
      "--no-review",
      "-y",
      "--interval",
      "1",
      "40",
    ]);
    await d.until(WAITING);
    sh(fx.main, "./scripts/azelf hold 40 --why 'I am working in it'");
    sh(fx.wt(44), "./scripts/db-lock.sh release");
    await d.until("DB lock free");
    const rounds = () => d?.output().match(/\[round \d+\]/g)?.length ?? 0;
    const seen = rounds();
    await waitFor("four more rounds", () => rounds() >= seen + 4);

    expect(d.output()).not.toContain("ending its session");
    expect(idling()).toBe(true);

    sh(fx.main, "./scripts/azelf release 40");
    await d.until(ENDING);
    await waitFor("the relaunched session", () =>
      existsSync(join(fx.root, "relaunched")),
    );
  });

  describe("whose new session is slow to start", () => {
    /**
     * The install of a session after the first one takes until `../go` is there.
     * Not a prep's, which holds the dispatcher's round.
     */
    const SLOW = `install: ${JSON.stringify([
      "bash",
      "-c",
      '[ -e ../first ] && grep -qx starting "$(git rev-parse --git-path azelf-start)" || exit 0; echo x >> ../installs; until [ -e ../go ]; do sleep 0.1; done',
    ])},`;
    const rounds = () => d?.output().match(/\[round \d+\]/g)?.length ?? 0;
    const moreRounds = async (n: number) => {
      const seen = rounds();
      await waitFor(`${n} more rounds`, () => rounds() >= seen + n);
    };
    const count = (text: string) => (d?.output() ?? "").split(text).length - 1;
    const landed = (fx: Consumer) =>
      waitFor(
        "the land",
        () => git(fx.main, "log", "-1", "--format=%s") === "feat: b",
      );

    it("is started once, opens its agent and lands, however many rounds the install takes", async () => {
      const fx = waiting(undefined, { configExtra: SLOW });
      d = startDispatcher(fx, [
        "--auto",
        "--no-review",
        "-y",
        "--interval",
        "1",
        "40",
      ]);
      await d.until(WAITING);
      sh(fx.wt(44), "./scripts/db-lock.sh release");
      await d.until(ENDING);
      await waitFor("the install", () => existsSync(join(fx.root, "installs")));
      await moreRounds(6);
      // The marker is what keeps the first session's commit from landing if
      // this start fails.
      expect(existsSync(join(fx.wt(40), ".slice-lock-wait"))).toBe(true);
      expect(existsSync(join(fx.root, "relaunched"))).toBe(false);

      writeFileSync(join(fx.root, "go"), "");
      await landed(fx);
      expect(git(fx.main, "log", "-2", "--format=%s")).toBe("feat: b\nfeat: a");
      expect(readFileSync(join(fx.root, "installs"), "utf8")).toBe("x\n");
      expect(count("ending its session")).toBe(1);
      expect(count("started #40")).toBe(2);
      expect(d.output()).not.toContain("never came up");
    });

    it("takes its slot and is not said to wait when the lock is claimed again meanwhile", async () => {
      const fx = waiting(undefined, { configExtra: SLOW });
      // Not to be started in the slot that the wait itself leaves free.
      fx.setTicket("41", { ready: false });
      d = startDispatcher(fx, [
        "--auto",
        "--no-review",
        "-y",
        "--max",
        "1",
        "--interval",
        "1",
        "40",
        "41",
      ]);
      await d.until(WAITING);
      sh(fx.wt(44), "./scripts/db-lock.sh release");
      await d.until(ENDING);
      await waitFor("the install", () => existsSync(join(fx.root, "installs")));
      sh(fx.wt(44), "./scripts/db-lock.sh claim");
      fx.setTicket("41", { ready: true });
      await d.until(/DB lock free[\s\S]*DB lock held by:/);
      await moreRounds(6);

      const since = d
        .output()
        .slice(d.output().lastIndexOf("DB lock held by:"));
      expect(since).not.toContain("waiting for it");
      expect(since).not.toContain("waiting for the lock");
      expect(since).toContain("1 running · 1 queued · ");
      expect(d.output()).not.toContain("starting #41");
      expect(count("ending its session")).toBe(1);
    });

    it("is not counted as a failed start when the dispatcher ended it", async () => {
      const fx = waiting();
      // The second launch is a start that the record does not show as one, and
      // that fails when its child is ended.
      const script = join(fx.main, "scripts", "slice-session.sh");
      const real = readFileSync(script, "utf8").split("\n").slice(1).join("\n");
      writeFileSync(
        script,
        `#!/usr/bin/env bash
if [ -e ../first ] && [ ! -e ../second ] && [[ " $* " != *" --prep-only "* ]]; then
  touch ../second
  record="$(git rev-parse --path-format=absolute --git-path azelf-start)"
  echo "open $(($(date +%s) + 600))" > "$record"
  echo $$ > .slice-live
  sleep 600
  echo "failed 1" > "$record"
  rm -f .slice-live
  exit 1
fi
${real}`,
      );
      d = startDispatcher(fx, [
        "--auto",
        "--no-review",
        "-y",
        "--interval",
        "1",
        "40",
      ]);
      await d.until(WAITING);
      sh(fx.wt(44), "./scripts/db-lock.sh release");
      await landed(fx);

      expect(count("ending its session")).toBe(2);
      expect(count("started #40")).toBe(3);
      expect(d.output()).not.toContain("never came up");
    });
  });

  describe("after it handed its slice over and was released", () => {
    const TOLD =
      "#40 waits on the DB lock, which is free now — tell its session to go on: it was answered after it handed its slice over, and a new one would not know the answer";

    /**
     * #40's waiting session has asked its question, and its transcript has
     * `said` in it a second after that. Then the lock frees.
     */
    const handedOver = async (
      said: (at: number) => object,
      auto = ["--auto", "--no-review"],
    ) => {
      const fx = waiting();
      const claude = join(fx.root, "claude");
      d = startDispatcher(fx, [...auto, "-y", "--interval", "1", "40"], {
        env: { CLAUDE_CONFIG_DIR: claude },
      });
      await d.until(WAITING);
      const wt = fx.wt(40);
      sh(wt, './scripts/slice-done.sh --hand-over "option A or B?"');
      const asked = statSync(join(wt, ".slice-interrupted")).mtimeMs;
      const dir = join(
        claude,
        "projects",
        realpathSync(wt).replace(/[^a-zA-Z0-9]/g, "-"),
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "1.jsonl"), jsonl(said(asked + 1000)));
      sh(fx.main, "./scripts/azelf release 40");
      sh(fx.wt(44), "./scripts/db-lock.sh release");
      return fx;
    };

    it("is left alone when a person answered it, and named once", async () => {
      await handedOver((at) => line.user(at, "Take option B, and go on"));
      await d?.until(/#40 waits on the DB lock|ending its session/);
      const rounds = () => d?.output().match(/\[round \d+\]/g)?.length ?? 0;
      const seen = rounds();
      await waitFor("four more rounds", () => rounds() >= seen + 4);

      expect(d?.output()).not.toContain("ending its session");
      expect(idling()).toBe(true);
      expect(d?.output().split(TOLD).length).toBe(2);
    });

    it("without --auto, is named without the offer to end it when a person answered it", async () => {
      await handedOver((at) => line.user(at, "Take option B, and go on"), []);
      await d?.until("#40 waits on the DB lock");

      expect(d?.output()).toContain(TOLD);
      expect(d?.output()).not.toContain("or end it");
      expect(idling()).toBe(true);
    });

    it("is ended and started again when nobody did", async () => {
      const fx = await handedOver((at) => line.answer(at, "Option A or B?"));
      await d?.until(ENDING);
      await waitFor("the relaunched session", () =>
        existsSync(join(fx.root, "relaunched")),
      );
      expect(d?.output()).not.toContain("#40 waits on the DB lock");
    });
  });

  it("does not end a session whose worktree changes every round", async () => {
    const fx = waiting(
      "while :; do date +%s%N >> busy.txt; git add busy.txt; git commit -qm busy; sleep 0.4; done",
    );
    d = startDispatcher(fx, [
      "--auto",
      "--no-review",
      "-y",
      "--interval",
      "1",
      "40",
    ]);
    await d.until(WAITING);
    sh(fx.wt(44), "./scripts/db-lock.sh release");
    await d.until("DB lock free");
    const rounds = () => d?.output().match(/\[round \d+\]/g)?.length ?? 0;
    const seen = rounds();
    await waitFor("four more rounds", () => rounds() >= seen + 4);

    expect(d.output()).not.toContain("ending its session");
    expect(idling()).toBe(true);
  });

  it("without --auto, says once that the lock is free and leaves the session alone", async () => {
    const fx = waiting();
    d = startDispatcher(fx, ["-y", "--interval", "1", "40"]);
    await waitFor("the refused claim", () =>
      existsSync(join(fx.wt(40), ".slice-lock-wait")),
    );
    sh(fx.wt(44), "./scripts/db-lock.sh release");
    const TOLD =
      "#40 waits on the DB lock, which is free now — tell its session to go on, or end it and it is started again";
    await d.until(TOLD);
    const rounds = () => d?.output().match(/\[round \d+\]/g)?.length ?? 0;
    const seen = rounds();
    await waitFor("four more rounds", () => rounds() >= seen + 4);

    expect(d.output().split(TOLD).length - 1).toBe(1);
    expect(d.output()).not.toContain("ending its session");
    expect(idling()).toBe(true);
  });
});

/**
 * A slice refused the DB lock has nothing to do until it frees, and its session
 * stays open. Counted in a slot, it kept the lock's holder from being started
 * again: the holder waited for the slot, and the slot for the holder's land.
 */
describe("a slice that waits on a held DB lock", () => {
  const ONE_SLOT = ["-y", "--max", "1"];
  const RUN = [...ONE_SLOT, "--interval", "0.5"];
  /** An agent at its prompt after its turn. The fixture ends it. */
  const IDLE = "while :; do sleep 0.2; done";
  const CLAIM = "./scripts/db-lock.sh claim";
  /** Something to commit in every round, for as long as `../busy` is there. */
  const BUSY =
    "while :; do if [ -e ../busy ]; then date +%s%N >> busy.txt; git add busy.txt; git commit -qm busy; fi; sleep 0.1; done";
  const make = (
    agent: string,
    more: Partial<Parameters<typeof makeConsumer>[0]> = {},
  ) => {
    const fx = makeConsumer({
      lockPaths: ["db"],
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      agent: ["bash", "-c", `n=\${PWD##*-}; ${agent}`, "agent"],
      ...more,
    });
    c = fx;
    return fx;
  };
  /** The round lines so far, one per round (`dispatcherEnv`), without the number. */
  const roundLines = () =>
    [...(d?.output() ?? "").matchAll(/\[round \d+\] (\d+ running .*)/g)].map(
      (m) => m[1] as string,
    );
  const moreRounds = async (n: number) => {
    const want = roundLines().length + n;
    const end = Date.now() + WAIT_LIMIT_MS;
    while (roundLines().length < want) {
      if (Date.now() > end)
        throw new Error(`timed out waiting for ${n} rounds`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it("lets the holder that was sent back start in the only slot, and is started after its land", async () => {
    // Round 1 lands #40, so #42 gets the slot while #41 is still done. Then
    // #41 is red on what #40 landed, and needs a session of its own.
    const fx = make(
      `if [ $n = 42 ]; then ${CLAIM} || ${IDLE}; echo c > c.txt; git add c.txt; git commit -qm "feat: c"; else echo more > more.txt; git add more.txt; git commit -qm "fix: more"; fi; ./scripts/slice-done.sh`,
      {
        worktrees: [40, 41],
        gate: [
          "bash",
          "-c",
          "if [ -f a.txt ] && [ -f b.txt ] && [ ! -f more.txt ]; then exit 1; fi",
        ],
      },
    );
    commitIn(fx.wt(40), "b.txt", "b\n", "feat: b");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    sh(fx.wt(41), CLAIM);
    writeFileSync(join(fx.wt(41), "db", "1.sql"), "select 1;\n");
    git(fx.wt(41), "add", "db/1.sql");
    commitIn(fx.wt(41), "a.txt", "a\n", "feat: a");
    sh(fx.wt(41), "./scripts/slice-done.sh");

    d = startDispatcher(fx, [
      "--auto",
      "--no-review",
      ...RUN,
      "40",
      "41",
      "42",
    ]);
    await d.until("#41 goes back to a session, once");
    expect(d.output()).toContain("starting #42");
    await d.until("starting #41");
    await d.until("plan complete");

    expect(await d.exited).toBe(0);
    expect(d.output().match(/starting #\d+/g)).toEqual([
      "starting #42",
      "starting #41",
      "starting #42",
    ]);
    expect(git(fx.main, "log", "-4", "--format=%s").split("\n")).toEqual([
      "feat: c",
      "fix: more",
      "feat: a",
      "feat: b",
    ]);
  });

  for (const [mode, flags] of [
    ["with --auto", ["--auto", "--no-review"]],
    ["without --auto", []],
  ] as const) {
    it(`${mode}, leaves its slot to a ticket that needs no lock, and nothing more starts when the lock frees`, async () => {
      const fx = make(`[ $n != 40 ] || ${CLAIM}; ${IDLE}`, { worktrees: [44] });
      sh(fx.wt(44), CLAIM);
      d = startDispatcher(fx, [...flags, ...RUN, "40", "41", "42"]);
      await d.until("starting #41");
      await d.until(
        "1 running · 1 waiting for the lock · 1 queued · 0 blocked",
      );

      sh(fx.wt(44), "./scripts/db-lock.sh release");
      await d.until("DB lock free");
      // Two sessions in one slot: #41 is not ended for it, and #42 waits.
      await d.until("2 running · 1 queued · 0 blocked · 3 open");
      await moreRounds(6);
      expect(d.output()).not.toContain("starting #42");
    });
  }

  it("keeps its slot while it still changes its worktree", async () => {
    const fx = make(`[ $n != 40 ] || ${CLAIM}; ${BUSY}`, { worktrees: [44] });
    writeFileSync(join(fx.root, "busy"), "");
    sh(fx.wt(44), CLAIM);
    d = startDispatcher(fx, [...ONE_SLOT, "--interval", "1", "40", "41"]);
    await d.until("waiting for it: #40 — relaunched when it frees");
    await moreRounds(6);
    expect(d.output()).not.toContain("starting #41");
    expect(roundLines().at(-1)).toMatch(/^1 running · 1 queued · /);

    // Quiet now, and only now is the slot free.
    rmSync(join(fx.root, "busy"));
    await d.until("starting #41");
  });

  it("is counted in the round line as waiting for the lock, and as running once it moves or the lock is free", async () => {
    const fx = make(`${CLAIM}; ${IDLE}`, { worktrees: [44] });
    sh(fx.wt(44), CLAIM);
    d = startDispatcher(fx, [...RUN, "40"]);
    const RUNNING = "1 running · 0 blocked · 1 open — land one to advance";
    const WAITING =
      "0 running · 1 waiting for the lock · 0 blocked · 1 open — land one to advance";
    /** The lines as they changed, once there are as many as wanted. */
    const lines = async (want: string[]) => {
      const changes = () =>
        roundLines().filter((line, i, all) => line !== all[i - 1]);
      const end = Date.now() + WAIT_LIMIT_MS;
      while (changes().length < want.length) {
        if (Date.now() > end) throw new Error(`timed out: ${changes()}`);
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(changes()).toEqual(want);
    };
    await lines([RUNNING, WAITING]);
    writeFileSync(join(fx.wt(40), "more.txt"), "more\n");
    await lines([RUNNING, WAITING, RUNNING, WAITING]);
    sh(fx.wt(44), "./scripts/db-lock.sh release");
    await lines([RUNNING, WAITING, RUNNING, WAITING, RUNNING]);
  });

  it("the run says at its start that more sessions than slots may be open, where a lock is configured", async () => {
    const note = (lockPaths: string[]) => {
      c = makeConsumer({ lockPaths, worktrees: [40] });
      asleepSession(c, 40, c.main);
      return runDispatcher(c, ["-y", "--once", "--max", "1", "40"]).out;
    };
    const NOTE = /note: 1 slices means 1 \S+ sessions running at once(.*)/;
    expect(note([]).match(NOTE)?.[1]).toBe(".");
    await endConsumer(c as Consumer);
    expect(note(["db"]).match(NOTE)?.[1]).toBe(
      ", and more open while some wait for the DB lock: those take no slot.",
    );
  });
});

/**
 * Two tickets that both need the DB lock, in one wave. The claim makes that
 * safe, but a session opened only to be refused at `db-lock.sh claim` is
 * wasted; the label keeps the second from starting at all.
 */
describe("exclusiveLockLabel", () => {
  const labelled = () => {
    const fx = makeConsumer({
      lockPaths: ["db"],
      remote: true,
      agent: ["true"],
      configExtra: 'exclusiveLockLabel: "db",',
    });
    fx.setTicket("40", { labels: ["db"] });
    fx.setTicket("44", { labels: ["db"] });
    return fx;
  };

  it("marks labelled tickets in the plan and counts them as one slot", () => {
    c = labelled();
    const r = runDispatcher(c, ["--plan", "40", "41", "44"]);

    expect(r.out).toContain("#40  t  [db]");
    expect(r.out).toContain("#44  t  [db]");
    expect(r.out).not.toContain("#41  t  [db]");
    expect(r.out).toContain(
      "#40, #44 carry [db] (exclusiveLockLabel): they run one at a time, in this order, whatever their wave says",
    );
    expect(r.out).toContain("widest wave: 2");
  });

  it("starts one labelled ticket at a time, and the next once it lands", async () => {
    c = labelled();
    d = startDispatcher(c, [
      "--auto",
      "-y",
      "--no-review",
      "--max",
      "3",
      "--interval",
      "1",
      "40",
      "41",
      "44",
    ]);
    await d.until("[db] one at a time: #40 in flight; waiting on it: #44");
    expect(d.output()).toContain("starting #40, #41");
    expect(d.output()).not.toContain("prepping #44");

    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until("landing #40");
    await d.until("starting #44");

    expect(
      d.output().split("waiting on it: #44").length - 1,
      "said once, not every round",
    ).toBe(1);
  });

  it("is refused with no exclusiveLockPaths to protect", () => {
    c = makeConsumer({ configExtra: 'exclusiveLockLabel: "db",' });
    const r = runDispatcher(c, ["--plan", "40"]);

    expect(r.code).not.toBe(0);
    expect(r.out).toContain(
      "exclusiveLockLabel is set but exclusiveLockPaths is empty",
    );
  });
});
