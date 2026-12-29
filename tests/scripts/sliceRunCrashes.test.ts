import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  fakeSession,
  sleepingClock,
  startDispatcher,
} from "./fixture";
import {
  azelfRelaunch,
  azelfRetry,
  endAfterEach,
  moreRounds,
  sessions,
} from "./runFixture";
import { WORKS, count, done, landed, make, start } from "./stuckFixture";

/**
 * An agent that crashes each time after it has come up. The run started the next
 * session at once, for as long as it went on.
 */

endAfterEach(() => {});

const PARKED =
  "✗ #40 is not started again — its agent crashed 3 times in a row, with no new commit in between.";
const ALL = "every agent crashes — the sessions of";

/**
 * Commits a part of its ticket once, and is killed. `which` is a pattern for the
 * tickets it does that to, for as long as `../crash` is there. Its number, counted per
 * ticket, is in $s, and its prompt is kept.
 */
const crashing = (
  which: string,
  opts: Parameters<typeof make>[0] = {},
  crash = `[ -e part.txt ] || { echo 1 > part.txt; git add part.txt; git commit -qm "feat: part of $n"; }
echo half > "half done.txt"; kill -KILL $$`,
) => {
  const fx = make({
    agent: [
      "bash",
      "-c",
      `n=\${PWD##*-}; echo x >> ../started$n; s=$(grep -c x ../started$n); printf "%s" "$1" > ../prompt$n-$s
if [ -e ../crash ]; then case $n in ${which}) ${crash} ;; esac; fi
rm -f "half done.txt"; ${WORKS}`,
      "agent",
    ],
    ...opts,
  });
  writeFileSync(join(fx.root, "crash"), "");
  return { fx, repair: () => rmSync(join(fx.root, "crash")) };
};
const started = (fx: Consumer, n: number) => {
  const file = join(fx.root, `started${n}`);
  return existsSync(file)
    ? readFileSync(file, "utf8").match(/x/g)?.length ?? 0
    : 0;
};
const prompt = (fx: Consumer, s: number) =>
  readFileSync(join(fx.root, `prompt40-${s}`), "utf8");

describe("an agent that crashes each time", () => {
  it("has its slice parked after the third, and the next ticket lands", async () => {
    const { fx } = crashing("40");
    const d = start(fx, ["--max", "1", "40", "41"]);
    expect(await d.exited).toBe(1);

    const out = d.output();
    expect(out).toContain("nothing can advance — every open slice is parked.");
    expect(started(fx, 40)).toBe(3);
    const parked = out.indexOf(PARKED);
    expect(parked, out).toBeGreaterThanOrEqual(0);
    const line = out.slice(parked, out.indexOf("\n", parked));
    expect(line).toMatch(
      /The last one was ended by SIGKILL \(exit code 137\) after \d+s, as the system does when memory runs out\./,
    );
    expect(line).toContain('Uncommitted: "half done.txt".');
    expect(line).toContain("at git status and git diff in its worktree");
    expect(out.slice(parked)).toContain(`     worktree: ${fx.wt(40)}\n`);
    expect(out).toContain(
      "parked — started again when its branch moves, or now with: azelf retry 40",
    );
    expect(out.indexOf("started #41")).toBeGreaterThan(parked);
    expect(landed(fx)).toEqual(["feat: 41"]);
    expect(out).not.toContain(ALL);
    expect(out).not.toContain("To land one without the review");
    // Nothing new is said to the sessions after a crash.
    expect(prompt(fx, 3)).toBe(prompt(fx, 2));
    expect(prompt(fx, 3)).not.toContain("left without finishing");
  });

  it("is not parked while each session commits something", async () => {
    const { fx } = crashing(
      "40",
      {},
      `[ $s -ge 6 ] || { git commit -q --allow-empty -m "part $s"; kill -KILL $$; }`,
    );
    const d = start(fx, ["40"]);
    expect(await d.exited).toBe(0);
    expect(started(fx, 40)).toBe(6);
    expect(d.output()).not.toContain("is not started again");
  });

  it("is not parked when it is the tab that was closed", async () => {
    // Its slice-session.sh, and then the agent itself.
    const { fx } = crashing(
      "40",
      {},
      `[ $s -ge 6 ] || { [ $((s % 2)) = 0 ] || kill -HUP $PPID; kill -HUP $$; }`,
    );
    const d = start(fx, ["40"]);
    expect(await d.exited).toBe(0);
    expect(started(fx, 40)).toBe(6);
    expect(d.output()).not.toContain("is not started again");
  });

  it("is counted apart from a session that leaves without finishing", async () => {
    const { fx } = crashing(
      "40",
      {},
      `case $s in 1|3) echo $s > "half done.txt"; kill -KILL $$ ;; 2) exit 0 ;; esac`,
    );
    const d = start(fx, ["40"]);
    expect(await d.exited).toBe(0);
    expect(started(fx, 40)).toBe(4);
    expect(d.output()).not.toContain("is not started again");
  });

  it("is taken up again by azelf retry and azelf relaunch", async () => {
    const { fx, repair } = crashing("40", { worktrees: [41] });
    // Keeps the run going while #40 is parked.
    const other = fakeSession(fx, 41);
    sessions.push(other);
    const d = start(fx, ["--max", "2", "40", "41"]);
    await d.until(PARKED);
    expect(azelfRetry(fx, "40").code).toBe(0);
    await d.until("#40: retry requested — taking it up again.");
    await d.until(/(is not started again[\s\S]*){2}/);
    expect(started(fx, 40)).toBe(6);
    repair();
    expect(azelfRelaunch(fx, "40").code).toBe(0);
    await d.until("#40: relaunch requested — opening a session.");
    done(fx, 41);
    await other.stop();
    expect(await d.exited).toBe(0);
    expect(started(fx, 40)).toBe(7);
  });

  it("is not parked without --auto", async () => {
    const { fx } = crashing("40");
    const d = startDispatcher(fx, ["-y", "--interval", "0.5", "40"]);
    await d.until(/(started #40[\s\S]*){5}/);
    expect(d.output()).not.toContain("is not started again");
  });
});

describe("agents that crash for every ticket", () => {
  it("parks none, tries one at a time, and goes on as before once one gets through", async () => {
    const { fx, repair } = crashing("*");
    const d = start(fx, ["--max", "2", "40", "41", "42", "43"]);
    await d.until(ALL);
    const total = () =>
      [40, 41, 42, 43].reduce((n, t) => n + started(fx, t), 0);
    const then = total();
    while (total() < then + 8) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(fx.wt(43))).toBe(false);
    for (const [, ids] of d
      .output()
      .split(ALL)[1]
      ?.matchAll(/starting (#.*)/g) ?? []) {
      expect(ids).toMatch(/^#\d+$/);
    }
    repair();

    expect(await d.exited).toBe(0);
    expect(landed(fx).filter((s) => !s.includes("part"))).toEqual(
      [40, 41, 42, 43].map((n) => `feat: ${n}`),
    );
    expect(count(d, ALL)).toBe(1);
    expect(d.output()).toMatch(
      /the session of #\d+ did not crash — starting tickets again as before/,
    );
    expect(d.output()).not.toContain("is not started again");
  });

  it("does not take a sleep for time in which a session stayed open", async () => {
    // The session that finds `../nap` holds the tracker's answer until the Mac has
    // slept for an hour, so the sleep falls inside a round. It crashes a second later.
    const { fx } = crashing(
      "*",
      {},
      `if rm ../nap 2>/dev/null; then
  printf get > ../tracker-held; sleep 1.5
  echo 3600000 > ../slept-ms; rm ../tracker-held; sleep 1; touch ../napped
fi; kill -KILL $$`,
    );
    const d = start(fx, ["--max", "2", "40", "41", "42"], {
      ...sleepingClock(fx).env,
      SLICE_SLEEP_GAP_SECONDS: "600",
    });
    await d.until(ALL);
    writeFileSync(join(fx.root, "nap"), "");
    while (!existsSync(join(fx.root, "napped"))) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await moreRounds(d, 3);
    expect(d.output()).not.toContain("did not crash");
    expect(count(d, ALL)).toBe(1);
  });

  it("takes back the park of the ticket that had the only slot, and ends the run after the time", async () => {
    const { fx } = crashing("*");
    const d = start(fx, ["--max", "1", "40", "41"], {
      SLICE_START_OUTAGE_SECONDS: "3",
    });
    expect(await d.exited).toBe(1);
    const out = d.output();
    const parked = out.indexOf(PARKED);
    expect(parked, out).toBeGreaterThanOrEqual(0);
    expect(out.indexOf("#40 is no longer parked")).toBeGreaterThan(parked);
    expect(out).toMatch(
      /nothing can advance — every agent has crashed since \d\d:\d\d, whatever the ticket\. How the last ones ended:\n {4}#4[01]: its agent was ended by SIGKILL .*\n {4}#4[01]: its agent was/,
    );
    expect(out).toMatch(
      /Then pick the run up again:\n\n {4}\S+ run .* 40 41\n/,
    );
    expect(count(d, "is not started again")).toBe(1);
    expect(landed(fx)).toEqual([]);
  });

  it("parks the tickets that go on crashing while others get through", async () => {
    const { fx } = crashing("40|41");
    const d = start(fx, ["--max", "2", "40", "41", "42", "43"]);
    await d.until(ALL);
    await d.until("the session of #42 did not crash");
    await d.until(/(landing #4[23][\s\S]*){2}2 open/);
    expect(landed(fx)).toEqual(["feat: 42", "feat: 43"]);
  });
});
