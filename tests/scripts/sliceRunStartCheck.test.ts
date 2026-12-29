import { existsSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  makeConsumer,
  runDispatcher,
  sh,
  sleepingClock,
  startDispatcher,
} from "./fixture";
import { endAfterEach } from "./runFixture";
import {
  CONFIG,
  NEEDS,
  args,
  askedAbout,
  fresh,
  refuse,
  wave,
} from "./startCheckFixture";

/**
 * A `startCheck` that gives no answer, in a run with nothing else to do. One that
 * reads something over the network can fail for a moment, and that ended the run.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

const times = (text: string) => (d?.output() ?? "").split(text).length - 1;

const FAILS = "echo 'no network'; exit 2";
/** Gives no answer the first `n` times it is asked about the ticket, then a yes. */
const failsFirst = (n: number) =>
  `[ "$(grep -cx "$SLICE_TICKET" ../asked)" -gt ${n} ] || { ${FAILS}; }`;

describe("a startCheck that fails, with nothing else to do", () => {
  const GOES_ON = "0 running · 0 blocked · 1 startCheck failing · 0 open";
  /** Waits until `n` more rounds have been said. */
  const rounds = async (n: number) => {
    const last = d?.output().match(/\[round (\d+)\](?!.*\[round)/s)?.[1];
    await d?.until(`[round ${Number(last) + n}]`);
  };

  it("for a moment: the tickets start at the next answer, after a land too, and all land", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 500,
      configExtra: CONFIG,
      agent: [
        "bash",
        "-c",
        'n=${PWD##*-}; echo a > a$n.txt; git add a$n.txt; git commit -qm "feat: $n"; ./scripts/slice-done.sh',
        "agent",
      ],
    });
    c.setTicket("41", {});
    c.setTicket("42", { blockedBy: ["41"] });
    refuse(c, "41", failsFirst(1));
    refuse(c, "42", failsFirst(2));
    d = startDispatcher(c, args("--auto", "--no-review", "41", "42"));

    expect(await d.exited, d.output()).toBe(0);
    const out = d.output();
    expect(out).toContain(
      "[round 1] #41 waits — startCheck itself failed: it exited 2\n    no network\n",
    );
    expect(out).toContain(
      "[round 1] 0 running · 1 blocked · 1 startCheck failing · 1 open",
    );
    expect(out).toContain("[round 2] #41 is in the run again");
    expect(out.indexOf("#42 waits — startCheck itself failed")).toBeGreaterThan(
      out.indexOf("landing #41"),
    );
    expect(times("#42 waits")).toBe(1);
    expect(out).toContain("plan complete");
    expect(askedAbout(c)).toEqual(["41", "41", "42", "42", "42"]);
  });

  it("for good: the run ends after 30 minutes, and says since when and how", async () => {
    c = fresh();
    refuse(c, "41", FAILS);
    const clock = sleepingClock(c);
    // No step is a sleep to this run: it was awake all the time.
    d = startDispatcher(c, args("41"), {
      env: { ...clock.env, SLICE_SLEEP_GAP_SECONDS: "999999" },
    });
    await d.until(GOES_ON);
    writeFileSync(clock.path, String(28 * 60_000));
    await rounds(3);
    expect(d.output()).not.toContain("nothing can advance");
    writeFileSync(clock.path, String(31 * 60_000));

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain(
      "nothing can advance — every ticket left waits on startCheck.",
    );
    expect(d.output()).toMatch(
      /── waiting on startCheck \(1\) ─+\n {2}#41 {2}startCheck itself failed: it exited 2, and has failed since \d\d:\d\d\n\n {2}To pick the run up again:/,
    );
    expect(times("#41 waits")).toBe(1);
    expect(d.output()).not.toContain("prepping");
    expect(existsSync(c.wt(41))).toBe(false);
  });

  it("starts the 30 minutes again after a sleep", async () => {
    c = fresh();
    refuse(c, "41", FAILS);
    const clock = sleepingClock(c);
    d = startDispatcher(c, args("41"), {
      env: { ...clock.env, SLICE_SLEEP_GAP_SECONDS: "600" },
    });
    await d.until(GOES_ON);
    writeFileSync(clock.path, "3600000");
    await rounds(3);
    expect(d.output()).not.toContain("nothing can advance");

    refuse(c, "41", NEEDS);
    expect(await d.exited).toBe(1);
  });

  it.each([
    [
      "an answer",
      () => refuse(c as Consumer, "41", NEEDS),
      "1 waiting on startCheck",
    ],
    [
      "a time in which nobody asked",
      () => c?.setTicket("41", { ready: false }),
      "1 paused",
    ],
  ])("starts the 30 minutes again after %s", async (_, change, said) => {
    c = wave();
    refuse(c, "41", FAILS);
    const clock = sleepingClock(c);
    d = startDispatcher(c, args("40", "41"), {
      env: { ...clock.env, SLICE_SLEEP_GAP_SECONDS: "999999" },
    });
    await d.until("1 startCheck failing");
    change();
    await d.until(said);
    writeFileSync(clock.path, String(40 * 60_000));
    refuse(c, "41", FAILS);
    c.setTicket("41", { ready: true });
    while (times("#41 waits — startCheck itself failed") < 2) {
      await new Promise((r) => setTimeout(r, 100));
    }
    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until(GOES_ON);
    await rounds(2);
    expect(d.output()).not.toContain("nothing can advance");
  });

  it("is told apart from a no, which ends the run at once when it is the only one", async () => {
    c = fresh(CONFIG, ["41", "42"]);
    refuse(c, "41", NEEDS);
    refuse(c, "42", FAILS);
    d = startDispatcher(c, args("41", "42"));
    await d.until(
      "0 running · 0 blocked · 1 waiting on startCheck · 1 startCheck failing · 0 open",
    );
    await rounds(2);
    expect(d.output()).not.toContain("nothing can advance");

    refuse(c, "42", NEEDS);
    expect(await d.exited).toBe(1);
    expect(d.output()).not.toContain("has failed since");

    const r = runDispatcher(c, args("41", "42"));
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("[round 2]");
  });

  it("is not waited for under --once", () => {
    c = fresh();
    refuse(c, "41", FAILS);
    const r = runDispatcher(c, args("--once", "41"));

    expect(r.out).toContain("--once: stopping here.");
    expect(askedAbout(c)).toEqual(["41"]);
  });
});
