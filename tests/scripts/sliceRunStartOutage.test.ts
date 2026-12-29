import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  fakeSession,
  git,
  makeConsumer,
  sleepingClock,
} from "./fixture";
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

/**
 * Lets the session of #42 come up and finish between a round's look for sessions
 * that came up and its look for lands. Its launch waits, and the dispatcher lets it
 * go in the middle of its look for lands, and stands still until #42 is done.
 *
 * It knows that place by #39, which is first in the plan and has a worktree with no
 * commit: the first time a round asks for the commits there is that look. The round
 * is known by its fetch, and the one after the launch is where it happens. Give the
 * environment to the dispatcher.
 */
const finishesBetweenTheLooks = (fx: Consumer): Record<string, string> => {
  const file = (name: string) => join(fx.root, name);
  const wrapper = join(fx.main, "scripts", "slice-session.sh");
  writeFileSync(
    wrapper,
    readFileSync(wrapper, "utf8").replace(
      "\n",
      `
if [[ "$1" == 42 && " $* " != *" --prep-only "* ]]; then
  touch "${file("waits")}"
  until [[ -e "${file("go")}" ]]; do sleep 0.05; done
fi
`,
    ),
  );
  git(fx.main, "commit", "-qam", "hold the launch of 42");
  const preload = file("between-the-looks.ts");
  writeFileSync(
    preload,
    `import cp from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const real = cp.spawnSync;
const until = (is) => {
  for (let i = 0; i < 1200 && !is(); i += 1) Bun.sleepSync(50);
};
let armed = false;
cp.spawnSync = (bin, args, opts) => {
  const cmd = [bin, ...(Array.isArray(args) ? args : [])].join(" ");
  if (cmd.startsWith("git fetch ")) {
    armed = existsSync(${JSON.stringify(fx.wt(42))});
    if (armed) until(() => existsSync(${JSON.stringify(file("waits"))}));
  }
  if (
    armed &&
    cmd.startsWith("git log --oneline ") &&
    opts?.cwd === ${JSON.stringify(fx.wt(39))} &&
    !existsSync(${JSON.stringify(file("go"))})
  ) {
    writeFileSync(${JSON.stringify(file("go"))}, "");
    // slice-done.sh writes the first and then deletes the second.
    until(
      () =>
        existsSync(${JSON.stringify(join(fx.wt(42), ".slice-ready-to-land"))}) &&
        !existsSync(${JSON.stringify(join(fx.wt(42), ".slice-live"))}),
    );
  }
  return real(bin, args, opts);
};
if (process.argv[1]?.endsWith("slice-run.ts")) syncBuiltinESMExports();
`,
  );
  return { BUN_OPTIONS: `--preload=${preload}` };
};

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

  it("notes a session that came up and finished between the two looks of a round", async () => {
    const fx = make({ worktrees: [39] });
    // Not in this run, so #39 stays where it is and is not started.
    fx.setTicket("38", {});
    fx.setTicket("39", { blockedBy: ["38"] });
    for (const id of FIVE) fx.setTicket(id, {});
    breakLaunches(fx, "40\n41");
    const env = finishesBetweenTheLooks(fx);
    const d = start(fx, ["--max", "2", "39", ...FIVE], env);
    await d.until(NONE);
    await d.until("landing #42");
    await d.until(/landing #42[\s\S]*\] starting #/);

    expect(existsSync(join(fx.root, "go"))).toBe(true);
    // Noted before the land, and then every free slot is filled in that round.
    expect(d.output()).toMatch(
      /the session of #42 came up — starting tickets again as before\n[\s\S]*landing #42[\s\S]*\] starting #4\d, #4\d\n/,
    );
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
