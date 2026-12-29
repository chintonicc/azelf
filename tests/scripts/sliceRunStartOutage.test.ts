import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeSession, makeConsumer, sleepingClock } from "./fixture";
import { endAfterEach, moreRounds, sessions } from "./runFixture";
import {
  breakLaunches,
  count,
  done,
  landed,
  make,
  start,
} from "./stuckFixture";

/**
 * Starts that fail whatever the ticket is. Each ticket was parked after three
 * windows, so a launcher that failed for some minutes used up the plan.
 */

endAfterEach(() => {});

describe("a launcher that fails for every ticket", () => {
  const FIVE = ["40", "41", "42", "43", "44"];
  const NONE = "no session comes up at all — the starts of #40, #41 failed";

  it("parks none, tries one ticket per window, and goes on as before once one comes up", async () => {
    const fx = make();
    const repair = breakLaunches(fx, "all");
    const d = start(fx, ["--max", "2", ...FIVE]);
    await d.until(NONE);
    const before = 2;
    expect(d.output().split(NONE)[0]?.split("prepping #").length).toBe(
      before + 1,
    );
    // Far more windows than the three that park a ticket.
    await d.until(new RegExp(`(prepping #[\\s\\S]*){${before + 9}}`));
    for (const [, ids] of d
      .output()
      .split(NONE)[1]
      ?.matchAll(/starting (#.*)/g) ?? []) {
      expect(ids).toMatch(/^#\d+$/);
    }
    // One more ticket was tried, and not all of them.
    expect(existsSync(fx.wt(42))).toBe(true);
    expect(existsSync(fx.wt(43))).toBe(false);
    repair();

    expect(await d.exited).toBe(0);
    expect(landed(fx)).toEqual(FIVE.map((n) => `feat: ${n}`));
    expect(count(d, "no session comes up at all")).toBe(1);
    expect(d.output()).toMatch(
      /the session of #\d+ came up — starting tickets again as before/,
    );
    expect(d.output()).not.toContain("is not started again");
  });

  it("takes back the park of the ticket that had the only slot", async () => {
    const fx = make();
    const repair = breakLaunches(fx, "all");
    const d = start(fx, ["--max", "1", "40", "41"]);
    await d.until("✗ #40 is not started again");
    await d.until(NONE);
    await d.until("#40 is no longer parked");
    repair();

    expect(await d.exited).toBe(0);
    expect(landed(fx)).toEqual(["feat: 40", "feat: 41"]);
  });

  it("counts the time from when it is known, not from the first ticket's failures", async () => {
    const fx = make();
    breakLaunches(fx, "all");
    // #40 has the one slot for three windows, which take longer than this.
    const d = start(fx, ["--max", "1", "40", "41"], {
      SLICE_START_OUTAGE_SECONDS: "1",
    });

    expect(await d.exited).toBe(1);
    expect(d.output().split(NONE)[1]).toContain("prepping #");
    expect(d.output()).toContain(
      "nothing can advance — no session has come up",
    );
  });

  it("ends the run with that reason after the time, and not while a session is open", async () => {
    const fx = make({ worktrees: [45] });
    breakLaunches(fx, "all");
    const session = fakeSession(fx, 45);
    sessions.push(session);
    const d = start(fx, ["--max", "3", "40", "41", "45"], {
      SLICE_START_OUTAGE_SECONDS: "3",
    });
    await d.until(
      /no session has come up since \d\d:\d\d, whatever the ticket — trying no more\. The run ends when #45 is done\./,
    );
    const tried = count(d, "prepping #");
    await moreRounds(d, 4);
    expect(count(d, "prepping #")).toBe(tried);
    done(fx, 45);
    await session.stop();

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(landed(fx)).toEqual(["feat: 45"]);
    expect(out).toMatch(
      /nothing can advance — no session has come up since \d\d:\d\d, whatever the ticket\. How the last starts failed:\n {4}#4[01]: no session has started\n {4}#4[01]: no session has started\n/,
    );
    expect(out).toMatch(
      /Then pick the run up again:\n\n {4}\S+ run .* 40 41\n/,
    );
    expect(count(d, "trying no more")).toBe(1);
    expect(out).not.toContain("── parked");
  });

  it("starts the time again after a sleep during a prep that fails", async () => {
    // The third prep sleeps for an hour. By then it is known that none comes up.
    // From the fifth on they go through.
    const fx = make({
      configExtra: `install: ${JSON.stringify([
        "bash",
        "-c",
        "echo x >> ../preps; n=$(grep -c x ../preps); [ $n != 3 ] || echo 3600000 > ../slept-ms; [ $n -gt 4 ]",
      ])},`,
    });
    const d = start(fx, ["--max", "2", "40", "41"], {
      ...sleepingClock(fx).env,
      SLICE_SLEEP_GAP_SECONDS: "600",
    });

    expect(await d.exited, d.output()).toBe(0);
    expect(count(d, NONE)).toBe(1);
    expect(existsSync(join(fx.root, "slept-ms"))).toBe(true);
    expect(landed(fx)).toEqual(["feat: 40", "feat: 41"]);
  });

  it("does not keep the others back when it is two tickets that fail", async () => {
    const fx = make();
    breakLaunches(fx, "40\n41");
    const d = start(fx, ["--max", "2", ...FIVE]);
    await d.until(NONE);
    // The third ticket is what shows that the launcher works.
    await d.until("the session of #42 came up — starting tickets again");
    // By then the two may have been parked, for failing while others came up.
    await d.until(/(landing #4[234][\s\S]*){3}2 open/);
    expect(landed(fx)).toEqual(["feat: 42", "feat: 43", "feat: 44"]);
  });

  it("changes nothing under manual(), where only a failed prep counts", async () => {
    const fx = makeConsumer({
      remote: true,
      agent: ["true"],
      configExtra: 'install: ["false"],',
    });
    const d = start(fx, ["40", "41"]);
    expect(await d.exited).toBe(1);
    expect(d.output()).toContain("every open slice is parked");
    expect(d.output()).not.toContain("no session comes up at all");
    expect(count(d, "prepping #")).toBe(6);
  });
});
