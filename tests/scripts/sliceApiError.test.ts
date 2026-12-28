import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  type Consumer,
  type Dispatcher,
  git,
  makeConsumer,
  sh,
  sleepingClock,
  startDispatcher,
} from "./fixture";
import { LIMIT, SLEPT, cutOff, jsonl, line } from "./transcripts";

/**
 * A session an API error cut off sits at its prompt, live, and nobody comes. On
 * consumer-a one slice lost its turn four times in a day that way. The
 * transcripts are the real format (transcripts.ts); every time in them, and
 * every file a sign of work could come from, is backdated.
 */

const MIN = 60_000;
let c: Consumer;
let d: Dispatcher | undefined;
let stop: (() => void) | undefined;
afterEach(async () => {
  await d?.stop();
  d = undefined;
  stop?.();
  stop = undefined;
  rmSync(c.root, { recursive: true, force: true });
});

const waitFor = async (what: string, ok: () => boolean) => {
  const end = Date.now() + WAIT_LIMIT_MS;
  while (!ok()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}:\n${d?.output()}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
};
const rounds = () =>
  d?.output().match(/\[round \d+\] \d+ running/g)?.length ?? 0;
const moreRounds = async (n: number) => {
  const seen = rounds();
  await waitFor(`${n} more rounds`, () => rounds() >= seen + n);
};
const transcripts = () =>
  join(
    c.root,
    "claude",
    "projects",
    realpathSync(c.wt(40)).replace(/[^a-zA-Z0-9]/g, "-"),
  );
const run = (args: string[], env: Record<string, string> = {}) => {
  d = startDispatcher(c, [...args, "-y", "--interval", "0.2", "40"], {
    env: { CLAUDE_CONFIG_DIR: join(c.root, "claude"), ...env },
  });
  return d;
};
const AUTO = ["--auto", "--no-review"];
const CUT = /#40: an API error cut its session off at \d\d:\d\d — ending it/;

describe("a session cut off by an API error, started again", () => {
  /**
   * Real sessions. Each one that is cut commits, leaves a file uncommitted,
   * writes the transcript a cut session leaves, and idles as a REPL does. The
   * one after `cuts` of them records what it finds, commits it and exits.
   */
  const sessions = (cuts: number, extra = "") => {
    const tag = `azelf-idle-${process.pid}-${Date.now()}`;
    stop = () => spawnSync("pkill", ["-f", tag]);
    const touch = (min: number) =>
      `perl -e 'utime(time-${min * 60}, time-${min * 60}, @ARGV)'`;
    const agent = `
echo x >> ../starts
n=$(wc -l < ../starts | tr -d ' ')
printf '%s\\n' "$1" > ../prompt-$n
if [ $n -gt ${cuts} ]; then
  cp half.txt ../found
  git add half.txt; git commit -qm 'feat: rest'; exit 0
fi
if [ $n = 1 ]; then
  echo a > a.txt; git add a.txt
  GIT_COMMITTER_DATE="@$(( $(date +%s) - 1200 )) +0000" git commit -qm 'feat: a'
  echo half > half.txt; ${touch(20)} half.txt
fi
dir="$CLAUDE_CONFIG_DIR/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"
mkdir -p "$dir"; cp ../cut.jsonl "$dir/$n.jsonl"; ${touch(10)} "$dir/$n.jsonl"
${touch(20)} .slice-live
exec bash -c 'while :; do sleep 1; done' ${tag}`;
    c = makeConsumer({
      remote: true,
      agent: ["bash", "-c", agent, "agent"],
      launch: true,
      startingGraceMs: 1_000,
      configExtra: extra,
    });
    writeFileSync(join(c.root, "cut.jsonl"), cutOff(Date.now() - 10 * MIN));
  };
  const starts = () =>
    readFileSync(join(c.root, "starts"), "utf8").trim().split("\n").length;

  it("keeps the commits and the uncommitted files, and lands what the new one finishes", async () => {
    sessions(1);
    run(AUTO);
    await d?.until("plan complete");

    const out = d?.output() ?? "";
    expect(out).toMatch(
      new RegExp(
        `${CUT.source}, to start the slice again \\(1 of 3 in this run\\); its commits and uncommitted files stay\\n {2}it said: ${SLEPT}`,
      ),
    );
    expect(out).not.toContain("has been quiet");
    expect(starts()).toBe(2);
    expect(readFileSync(join(c.root, "found"), "utf8")).toBe("half\n");
    expect(readFileSync(join(c.root, "prompt-2"), "utf8")).toContain(
      "already has work from an earlier session of this ticket",
    );
    // The first session's commit did not land as a finished ticket.
    expect(git(c.main, "log", "-2", "--format=%s")).toBe("feat: rest\nfeat: a");
    expect(out.match(/landing #40/g)).toHaveLength(1);
  });

  it("does so three times in a run, and then says it is quiet and why", async () => {
    sessions(99, "quietAfterMinutes: 1,");
    run(AUTO);
    await d?.until("(3 of 3 in this run)");
    await d?.until(/#40 has been quiet for 10 min/);
    await moreRounds(3);

    const out = d?.output() ?? "";
    expect(out.match(new RegExp(CUT, "g"))).toHaveLength(3);
    expect(out).toMatch(
      new RegExp(
        `its session stopped at \\d\\d:\\d\\d on an API error, after 3 restarts for one in this run: ${SLEPT}\\n {2}look at its tab`,
      ),
    );
    expect(starts()).toBe(4);
  });
});

describe("a session that stopped on an API error, and is left alone or not", () => {
  /** A live session of an --auto run in #40, cut off ten minutes ago. */
  const cutOne = (
    opts: {
      transcript?: string;
      transcriptAge?: number;
      liveAge?: number;
      selfLand?: boolean;
      consumer?: Parameters<typeof makeConsumer>[0];
    } = {},
  ) => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      ...opts.consumer,
    });
    const wt = c.wt(40);
    const then = Math.floor((Date.now() - 20 * MIN) / 1000);
    writeFileSync(join(wt, "a.txt"), "a\n");
    git(wt, "add", "a.txt");
    sh(wt, `GIT_COMMITTER_DATE="@${then} +0000" git commit -qm 'feat: a'`);
    const script = join(c.root, "slice-session.sh");
    writeFileSync(script, "sleep 1000\n");
    const session = spawn("bash", [script, "40"], {
      cwd: c.root,
      stdio: "ignore",
      detached: true,
    });
    const pid = session.pid as number;
    const alive = () =>
      session.exitCode === null && session.signalCode === null;
    stop = () => {
      if (alive()) process.kill(-pid, "SIGKILL");
    };
    if (opts.selfLand !== false) {
      writeFileSync(join(wt, ".slice-flags"), "--self-land\n");
    }
    const old = (path: string, min: number) => {
      const t = new Date(Date.now() - min * MIN);
      utimesSync(path, t, t);
    };
    const live = join(wt, ".slice-live");
    writeFileSync(live, `${pid}\n`);
    old(live, opts.liveAge ?? 20);
    const file = join(transcripts(), "s.jsonl");
    mkdirSync(transcripts(), { recursive: true });
    writeFileSync(file, opts.transcript ?? cutOff(Date.now() - 10 * MIN));
    old(file, opts.transcriptAge ?? 10);
    return { alive, old, wt };
  };

  /** The control for everything below: as it stands, this one is ended. */
  it("is ended under --auto", async () => {
    const s = cutOne();
    run(AUTO);
    await d?.until(CUT);
    await waitFor("the session's end", () => !s.alive());
  });

  /**
   * The Mac slept an hour while another slice landed. The error is from a minute
   * before that, so the session has had one minute, whatever the clock says.
   */
  it("is given its five minutes after a sleep during a land", async () => {
    const s = cutOne({
      transcript: cutOff(Date.now() - MIN),
      transcriptAge: 1,
      consumer: {
        worktrees: [40, 41],
        gate: ["bash", "-c", "echo 3600000 > ../slept-ms"],
      },
    });
    const wt = c.wt(41);
    writeFileSync(join(wt, "b.txt"), "b\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-qm", "feat: b");
    sh(wt, "./scripts/slice-done.sh");
    const clock = sleepingClock(c);
    d = startDispatcher(c, [...AUTO, "-y", "--interval", "0.2", "40", "41"], {
      env: {
        CLAUDE_CONFIG_DIR: join(c.root, "claude"),
        SLICE_SLEEP_GAP_SECONDS: "600",
        ...clock.env,
      },
    });
    await d.until("landing #41");
    await moreRounds(3);
    expect(existsSync(clock.path)).toBe(true);
    expect(d.output()).not.toMatch(CUT);
    expect(s.alive()).toBe(true);

    // And no more than that: six minutes on, awake, it is ended.
    writeFileSync(clock.path, String(3_600_000 + 6 * MIN));
    await d.until(CUT);
    await waitFor("the session's end", () => !s.alive());
  });

  it("keeps its session, and its claim, when the agent cannot be ended", async () => {
    const s = cutOne();
    const bin = join(c.root, "no-pkill");
    mkdirSync(bin);
    writeFileSync(join(bin, "pkill"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "pkill"), 0o755);
    run(AUTO, { PATH: `${bin}:${process.env.PATH}` });
    await d?.until(/could not end the agent under pid \d+ — close that tab/);
    await d?.until(/\] 1 running/);

    expect(s.alive()).toBe(true);
    expect(existsSync(join(s.wt, ".slice-interrupted"))).toBe(false);
    expect(d?.output()).not.toContain("starting #40");
  });

  const excluded: [string, () => ReturnType<typeof cutOne>][] = [
    [
      "is held",
      () => {
        const s = cutOne();
        sh(s.wt, './scripts/slice-done.sh --hand-over "sign in"');
        return s;
      },
    ],
    [
      "said its turn is over",
      () => {
        const s = cutOne();
        sh(s.wt, './scripts/slice-finished.sh --stuck -m "the gates are red"');
        return s;
      },
    ],
    [
      "waits for the DB lock",
      () => {
        const s = cutOne({
          consumer: { worktrees: [40, 44], lockPaths: ["db"] },
        });
        sh(c.wt(44), "./scripts/db-lock.sh claim");
        writeFileSync(join(s.wt, ".slice-lock-wait"), "");
        return s;
      },
    ],
    ["has a transcript that still grows", () => cutOne({ transcriptAge: 0 })],
    [
      "has a subagent at work",
      () => {
        const s = cutOne();
        mkdirSync(join(transcripts(), "s", "subagents"), { recursive: true });
        writeFileSync(
          join(transcripts(), "s", "subagents", "agent-1.jsonl"),
          "",
        );
        return s;
      },
    ],
    [
      "was cut off a minute ago",
      () => cutOne({ transcript: cutOff(Date.now() - MIN), transcriptAge: 1 }),
    ],
    [
      "went on since",
      () =>
        cutOne({
          transcript:
            cutOff(Date.now() - 11 * MIN) +
            jsonl(line.user(Date.now() - 10 * MIN, "go on")),
        }),
    ],
    [
      "is newer than the error, which the session before it had",
      () => cutOne({ liveAge: 8 }),
    ],
    [
      "has a rebase in progress",
      () => {
        const s = cutOne();
        mkdirSync(
          git(
            s.wt,
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "rebase-merge",
          ),
        );
        return s;
      },
    ],
    ["was started without --auto", () => cutOne({ selfLand: false })],
  ];
  it.each(excluded)("is left alone when it %s", async (_, setup) => {
    const s = setup();
    run(AUTO);
    await d?.until("[round 1]");
    await moreRounds(3);

    expect(d?.output()).not.toMatch(CUT);
    expect(s.alive()).toBe(true);
  });

  describe("after it handed its slice over", () => {
    /** Handed over `min` minutes ago, and released. */
    const handedOver = (s: ReturnType<typeof cutOne>, min: number) => {
      sh(s.wt, './scripts/slice-done.sh --hand-over "option A or B?"');
      sh(c.main, "./scripts/azelf release 40");
      s.old(join(s.wt, ".slice-interrupted"), min);
    };
    /**
     * By the clock when the test runs, as the hand-over is. Read when the file
     * was loaded, the answer was older than the hand-over it came after as soon
     * as the tests before this one had taken two minutes.
     */
    const answered = () => ({
      transcript:
        jsonl(line.user(Date.now() - 12 * MIN, "Take option B, and go on")) +
        cutOff(Date.now() - 10 * MIN),
      consumer: { configExtra: "quietAfterMinutes: 1," },
    });
    const leftAlone = async (s: ReturnType<typeof cutOne>) => {
      run(AUTO);
      await d?.until("has been quiet for 10 min");
      await moreRounds(3);

      expect(d?.output()).toMatch(
        new RegExp(
          `its session stopped at \\d\\d:\\d\\d on an API error: ${SLEPT}\\n {2}look at its tab`,
        ),
      );
      expect(d?.output()).not.toMatch(CUT);
      expect(s.alive()).toBe(true);
    };

    it("is left alone when a person answered it", async () => {
      const s = cutOne(answered());
      handedOver(s, 14);
      await leftAlone(s);
    });

    it("is left alone when the answer came before its second hand-over", async () => {
      const s = cutOne(answered());
      handedOver(s, 14);
      sh(s.wt, './scripts/slice-done.sh --hand-over "and now sign in"');
      sh(c.main, "./scripts/azelf release 40");
      await leftAlone(s);
    });

    it("is ended when nobody did", async () => {
      const s = cutOne(answered());
      handedOver(s, 11);
      run(AUTO);
      await d?.until(CUT);
      await waitFor("the session's end", () => !s.alive());
    });
  });

  it("is not started again once it said done, whatever its transcript ends on", async () => {
    cutOne({ consumer: { gate: ["false"] } });
    sh(c.wt(40), "./scripts/slice-done.sh");
    run(AUTO);
    // Parked on its red gate, and with nothing else to do the run ends.
    expect(await d?.exited).toBe(1);

    expect(d?.output()).toContain("the gates are red");
    expect(d?.output()).not.toMatch(CUT);
    expect(d?.output()).not.toContain("starting #40");
  });

  for (const [what, entry, text] of [
    ["a usage limit", line.limit, LIMIT],
    ["an error it does not know", line.unseen, "Please run /login"],
  ] as const) {
    it(`is only reported, at once, for ${what}`, async () => {
      const s = cutOne({
        transcript: jsonl(entry(Date.now() - 1000)),
        transcriptAge: 0,
      });
      run(AUTO);
      await d?.until(
        /#40: its session stopped at \d\d:\d\d on an error a new session would run into as well: /,
      );
      s.old(join(transcripts(), "s.jsonl"), 10);
      await moreRounds(3);

      const out = d?.output() ?? "";
      expect(out.split(`run into as well: ${text}\n`)).toHaveLength(2);
      expect(out).not.toMatch(CUT);
      expect(s.alive()).toBe(true);
    });
  }

  it("is not ended without --auto: the quiet line names the error", async () => {
    const s = cutOne({ consumer: { configExtra: "quietAfterMinutes: 1," } });
    run([]);
    await d?.until("has been quiet for 10 min");
    await moreRounds(3);

    const out = d?.output() ?? "";
    expect(out).toMatch(
      new RegExp(
        `its session stopped at \\d\\d:\\d\\d on an API error: ${SLEPT}\\n {2}look at its tab: it goes on when it is told to`,
      ),
    );
    expect(out).not.toMatch(CUT);
    expect(s.alive()).toBe(true);
  });
});
