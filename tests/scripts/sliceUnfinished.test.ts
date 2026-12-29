import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Crashes,
  crashesOf,
  howItCrashed,
  restartUnfinishedCount,
  setCrashCount,
  unfinishedSessions,
} from "../../scripts/slice-unfinished";
import { AZELF, type Consumer, commitIn, git, makeConsumer } from "./fixture";
import { endAfterEach } from "./runFixture";

let c: Consumer | undefined;
endAfterEach(() => {
  c = undefined;
});

/** What slice-session.sh counts, without a dispatcher. */
const consumer = (agent: string) => {
  c = makeConsumer({
    worktrees: [40],
    agent: ["bash", "-c", agent, "agent"],
  });
  return c;
};
const session = (fx: Consumer, bash = "bash", args = ["--self-land"]) =>
  spawnSync(bash, [join(AZELF, "scripts", "slice-session.sh"), "40", ...args], {
    cwd: fx.wt(40),
    encoding: "utf8",
  });
const BASHES = ["bash", "/bin/bash"].filter(
  (b) => b === "bash" || existsSync(b),
);
const LEAVE = "echo half > half.txt";

describe("the count of sessions that left without finishing", () => {
  it.each(BASHES)(
    "goes up with each, and starts from zero after a new commit, from %s",
    (bash) => {
      const fx = consumer(`${LEAVE}; . ../more`);
      const wt = fx.wt(40);
      const more = (what: string) =>
        writeFileSync(join(fx.root, "more"), `${what}\n`);
      more("");
      expect(session(fx, bash).status).toBe(86);
      expect(unfinishedSessions(wt)).toBe(1);
      session(fx, bash);
      expect(unfinishedSessions(wt)).toBe(2);
      restartUnfinishedCount(wt);
      expect(unfinishedSessions(wt)).toBe(0);
      session(fx, bash);
      expect(unfinishedSessions(wt)).toBe(1);

      more("git commit -q --allow-empty -m x");
      session(fx, bash);
      expect(unfinishedSessions(wt)).toBe(0);

      // One that somebody made between two sessions ends the row too.
      more("");
      session(fx, bash);
      expect(unfinishedSessions(wt)).toBe(1);
      commitIn(wt, "b.txt", "b\n", "feat: b");
      session(fx, bash);
      expect(unfinishedSessions(wt)).toBe(1);
    },
  );

  it("counts a session that only rebased its slice onto the base", () => {
    const fx = consumer(`git rebase -q main; ${LEAVE}`);
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    commitIn(fx.main, "b.txt", "b\n", "feat: b");
    const before = git(fx.wt(40), "rev-parse", "HEAD");
    session(fx);
    expect(git(fx.wt(40), "rev-parse", "HEAD")).not.toBe(before);
    expect(unfinishedSessions(fx.wt(40))).toBe(1);
  });

  it.each([
    ["crashed", `${LEAVE}; exit 1`],
    ["waits for the DB lock", `${LEAVE}; touch .slice-lock-wait`],
    ["was relaunched", `${LEAVE}; echo relaunch > .slice-interrupted`],
    [
      "handed its slice over",
      `${LEAVE}; ./scripts/slice-done.sh --hand-over "sign in"`,
    ],
  ])("stays as it is for one that %s", (_, agent) => {
    const fx = consumer(`[ ! -e ../then ] || { ${agent}; exit; }; ${LEAVE}`);
    session(fx);
    expect(unfinishedSessions(fx.wt(40))).toBe(1);
    writeFileSync(join(fx.root, "then"), "");
    session(fx);
    expect(unfinishedSessions(fx.wt(40))).toBe(1);
  });

  it.each([
    ["is marked done", "rm half.txt; ./scripts/slice-done.sh"],
    ["leaves its commits and a clean tree", "rm half.txt"],
  ])("ends with one that %s", (_, agent) => {
    const fx = consumer(`[ ! -e ../then ] || { ${agent}; exit; }; ${LEAVE}`);
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    session(fx);
    expect(unfinishedSessions(fx.wt(40))).toBe(1);
    writeFileSync(join(fx.root, "then"), "");
    session(fx);
    expect(unfinishedSessions(fx.wt(40))).toBe(0);
  });

  it("does not count one that a person started and left", () => {
    const fx = consumer(LEAVE);
    session(fx, "bash", []);
    expect(unfinishedSessions(fx.wt(40))).toBe(0);
  });
});

describe("the count of crashes", () => {
  const KILLED = `${LEAVE}; kill -KILL $$`;
  const crashes = (fx: Consumer) => crashesOf(fx.wt(40))?.count ?? 0;

  it.each(BASHES)(
    "goes up with each, and begins again after a new commit, from %s",
    (bash) => {
      const fx = consumer(`. ../more; ${KILLED}`);
      const wt = fx.wt(40);
      const more = (what: string) =>
        writeFileSync(join(fx.root, "more"), `${what}\n`);
      more("");
      const before = Date.now();
      expect(session(fx, bash).status).toBe(137);
      expect(crashesOf(wt)).toMatchObject({ count: 1, code: 137 });
      expect(crashesOf(wt)?.endedAt).toBeGreaterThan(before - 1000);
      session(fx, bash);
      session(fx, bash);
      expect(crashes(fx)).toBe(3);
      setCrashCount(wt, 1);
      session(fx, bash);
      expect(crashes(fx)).toBe(2);

      more("git commit -q --allow-empty -m x");
      session(fx, bash);
      session(fx, bash);
      expect(crashes(fx)).toBe(1);

      // A rebase brings none.
      commitIn(fx.main, "b.txt", "b\n", "feat: b");
      more("rm -f half.txt; git rebase -q main");
      session(fx, bash);
      expect(git(wt, "log", "--format=%s")).toContain("feat: b");
      expect(crashes(fx)).toBe(2);
      expect(unfinishedSessions(wt)).toBe(0);
    },
  );

  it("counts an error after the first seconds, and says how long it was open", () => {
    const fx = consumer("sleep 2; exit 3");
    spawnSync("./scripts/slice-session.sh", ["40", "--self-land"], {
      cwd: fx.wt(40),
      env: { ...process.env, SLICE_UP_AFTER_SECONDS: "0" },
    });
    const crash = crashesOf(fx.wt(40)) as Crashes;
    expect(crash).toMatchObject({ count: 1, code: 3 });
    expect(crash.lastedMs).toBeGreaterThanOrEqual(1000);
    expect(howItCrashed(crash, "2s")).toBe("ended with exit code 3 after 2s");
  });

  it.each([
    ["left without finishing", LEAVE],
    ["was closed with its tab", `${LEAVE}; kill -HUP $$`],
    ["was ended by SIGTERM", `${LEAVE}; kill -TERM $$`],
    ["could not be opened", `${LEAVE}; exit 1`],
    ["waits for the DB lock", `touch .slice-lock-wait; ${KILLED}`],
    ["was relaunched", `echo relaunch > .slice-interrupted; ${KILLED}`],
  ])("stays as it is for one that %s", (_, agent) => {
    const fx = consumer(`[ ! -e ../then ] || { ${agent}; exit; }; ${KILLED}`);
    session(fx);
    expect(crashes(fx)).toBe(1);
    writeFileSync(join(fx.root, "then"), "");
    session(fx);
    expect(crashes(fx)).toBe(1);
  });

  it("ends with a session that is marked done, also when that one crashes", () => {
    const fx = consumer(
      `[ -e ../then ] || { ${KILLED}; }; rm half.txt; ./scripts/slice-done.sh; kill -KILL $$`,
    );
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    session(fx);
    expect(crashes(fx)).toBe(1);
    writeFileSync(join(fx.root, "then"), "");
    session(fx);
    expect(crashes(fx)).toBe(0);
  });

  it("does not count one that a person started", () => {
    const fx = consumer(KILLED);
    session(fx, "bash", []);
    expect(crashes(fx)).toBe(0);
  });
});
