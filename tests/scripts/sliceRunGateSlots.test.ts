import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { nextLandDir } from "@/scripts/slice-lock";
import { describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  AZELF,
  type Consumer,
  type Dispatcher,
  commitIn,
  endConsumer,
  git,
  makeConsumer,
  ownedBy,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import { endAfterEach, moreRounds } from "./runFixture";

/**
 * The gate slots: how many lands run their gates at once on one machine, over
 * all runs in all repos (`landGatesAtOnce`).
 */

endAfterEach(() => {});

const LOCK = join(AZELF, "scripts", "slice-lock.ts");
/** Where the consumer that was made last keeps them, and every run started since. */
const slotsDir = () =>
  join(process.env.AZELF_LOCKS_DIR as string, "gate-slots");
const slots = () =>
  existsSync(slotsDir())
    ? readdirSync(slotsDir())
        .filter((n) => /^\d+$/.test(n))
        .sort()
    : [];
const WAITS = "waits for a gate slot";
const waits = (d: Dispatcher) => d.output().split(WAITS).length - 1;
const head = (fx: Consumer) => git(fx.main, "log", "-1", "--format=%s");
const lines = (fx: Consumer, name: string) =>
  existsSync(join(fx.root, name))
    ? readFileSync(join(fx.root, name), "utf8").trim().split("\n")
    : [];
const open = (fx: Consumer, name: string) =>
  writeFileSync(join(fx.root, name), "");

async function eventually(what: string, is: () => boolean): Promise<void> {
  const end = Date.now() + WAIT_LIMIT_MS;
  while (!is()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Shell code that waits until the test opens `name`, from a worktree. */
const until = (name: string) => `until [ -e ../${name} ]; do sleep 0.1; done`;

/** A land of another repo in slot `n`: a live process that has it. */
const holdSlot = (fx: Consumer, n: number): ChildProcess => {
  const other = ownedBy(fx, spawn("sleep", ["600"], { stdio: "ignore" }));
  mkdirSync(slotsDir(), { recursive: true });
  const r = spawnSync(
    "bun",
    [
      ...[LOCK, "acquire", join(slotsDir(), String(n))],
      ...["--pid", String(other.pid), "--label", `#9${n} in other`],
      ...["--what", "gates", "--wait", "0"],
    ],
    { encoding: "utf8", env: process.env },
  );
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  return other;
};

/** ticket/<n> with one commit, `feat: <n>`, marked done. */
const done = (fx: Consumer, n: number, flags = "") => {
  commitIn(fx.wt(n), `${n}.txt`, "x\n", `feat: ${n}`);
  sh(fx.wt(n), `./scripts/slice-done.sh ${flags}`);
};

const RUN = ["--auto", "-y", "--no-review", "--interval", "1"];

describe("three runs in three repos", () => {
  const GATE = ["bash", "-c", `echo gate >> ../gates; ${until("gate-go")}`];

  it("the third runs no gate while two do, starts a session meanwhile, and lands when a slot is free", async () => {
    const a = makeConsumer({ worktrees: [40], remote: true, gate: GATE });
    const b = makeConsumer({ worktrees: [41], remote: true, gate: GATE });
    const third = makeConsumer({
      worktrees: [42],
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      gate: GATE,
      agent: ["bash", "-c", "while :; do sleep 0.2; done", "agent"],
    });
    done(a, 40);
    done(b, 41);
    done(third, 42);

    const runA = startDispatcher(a, [...RUN, "40"]);
    await eventually("#40's gate", () => lines(a, "gates").length === 1);
    const runB = startDispatcher(b, [...RUN, "41"]);
    await eventually("#41's gate", () => lines(b, "gates").length === 1);
    expect(slots()).toEqual(["1", "2"]);

    const run = startDispatcher(third, [...RUN, "42", "43"]);
    await run.until(WAITS);
    expect(run.output()).toContain(
      `  #42 waits for a gate slot: the gates of #40 in repo (pid ${runA.pid}), #41 in repo (pid ${runB.pid}) are running on this machine, and landGatesAtOnce is 2. Trying again next round.\n`,
    );
    await run.until("prepping #43");
    await moreRounds(run, 3);
    expect(waits(run)).toBe(1);
    expect(run.output()).toContain("1 running · 1 to land · ");
    expect(run.output()).not.toContain("landing one");
    expect(lines(third, "gates")).toEqual([]);
    // Another run on this repo could land now, if it got a slot.
    await eventually(
      "the land reservation to be given back",
      () => !existsSync(nextLandDir(third.main)),
    );

    open(a, "gate-go");
    await eventually("#42's gate", () => lines(third, "gates").length === 1);
    expect(await runA.exited, runA.output()).toBe(0);
    expect(head(a)).toBe("feat: 40");
    expect(head(b)).toBe("init");
    open(third, "gate-go");
    await run.until("1 running · 0 blocked · 1 open —");
    expect(head(third)).toBe("feat: 42");
    expect(slots()).toEqual(["2"]);

    open(b, "gate-go");
    expect(await runB.exited, runB.output()).toBe(0);
    expect(slots()).toEqual([]);
  });

  it("a run that was killed in its gates does not keep its slot", async () => {
    const a = makeConsumer({ worktrees: [40], remote: true, gate: GATE });
    const b = makeConsumer({
      worktrees: [41],
      remote: true,
      configExtra: "landGatesAtOnce: 1,",
    });
    done(a, 40);
    done(b, 41);
    const runA = startDispatcher(a, [...RUN, "40"]);
    await eventually("#40's gate", () => lines(a, "gates").length === 1);
    const runB = startDispatcher(b, [...RUN, "41"]);
    await runB.until(WAITS);
    expect(runB.output()).toContain("and landGatesAtOnce is 1.");

    process.kill(runA.pid, "SIGKILL");
    // Its gate goes on without it, until this.
    open(a, "gate-go");

    await runB.until(
      `took over the gate slot of #40 in repo (pid ${runA.pid}) — that process is no longer running`,
    );
    expect(await runB.exited, runB.output()).toBe(0);
    expect(head(b)).toBe("feat: 41");
    expect(slots()).toEqual([]);
  });
});

describe("landGatesAtOnce", () => {
  it("0 sets no limit", () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      gate: ["bash", "-c", 'ls "$AZELF_LOCKS_DIR/gate-slots" > ../slots'],
      configExtra: "landGatesAtOnce: 0,",
    });
    done(fx, 40);
    for (const n of [1, 2, 3]) holdSlot(fx, n);

    const r = runDispatcher(fx, [...RUN, "--once", "40"]);

    expect(r.out).not.toContain(WAITS);
    expect(head(fx), r.ending).toBe("feat: 40");
    // It counts for the others, which go by their own number.
    expect(lines(fx, "slots")).toEqual(["1", "2", "3", "4"]);
    expect(slots()).toEqual(["1", "2", "3"]);
  });

  it("is refused when it is no whole number from 0 on, with the reason", async () => {
    for (const value of ["-1", "1.5", '"2"', "null"]) {
      const fx = makeConsumer({ configExtra: `landGatesAtOnce: ${value},` });
      const r = runDispatcher(fx, ["--plan"]);
      expect(r.code, value).not.toBe(0);
      expect(r.out).toContain(
        "landGatesAtOnce must be a whole number, 0 or more: how many lands may run their gates at once on this machine — 0 sets no limit",
      );
      await endConsumer(fx);
    }
  });
});

describe("a gate slot is given back", () => {
  it("after a park", () => {
    const fx = makeConsumer({ worktrees: [40], remote: true, gate: ["false"] });
    done(fx, 40);

    const r = runDispatcher(fx, [...RUN, "--once", "40"]);

    expect(r.out).toContain("did not land");
    expect(existsSync(slotsDir())).toBe(true);
    expect(slots()).toEqual([]);
  });

  it("by a run that is stopped in its gates", async () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      gate: [
        "bash",
        "-c",
        `echo gate >> ../gates; ${until("gate-go")}; exit 1`,
      ],
    });
    done(fx, 40);
    const d = startDispatcher(fx, [...RUN, "40"]);
    await eventually("the gate", () => lines(fx, "gates").length === 1);
    expect(slots()).toEqual(["1"]);

    process.kill(d.pid, "SIGTERM");
    open(fx, "gate-go");
    await d.exited;

    expect(slots()).toEqual([]);
  });
});

/** What a land does without this machine: wait for CI, and let an agent work. */
describe("a land holds no gate slot", () => {
  /** The config's gates, with one that waits for CI before or after the local one. */
  const withCi = (order: "local, ci" | "ci, local") => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      gate: [
        "bash",
        "-c",
        'ls "$AZELF_LOCKS_DIR/gate-slots" >> ../slots-in-gate',
      ],
    });
    const config = join(fx.main, "slice.config.ts");
    const ci = `{ name: "CI: Tests", landOnly: true, run: (ctx) => (ctx.exec(["bash", "-c", ${JSON.stringify(
      `echo ci >> ../ci; ${until("ci-go")}`,
    )}], ctx.worktree), { ok: true }) }`;
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(/gates: \[(.*)\],/, (_, local) =>
        order === "local, ci"
          ? `gates: [${local}, ${ci}],`
          : `gates: [${ci}, ${local}],`,
      ),
    );
    done(fx, 40);
    return fx;
  };

  it("while it waits for CI", async () => {
    const fx = withCi("local, ci");
    const d = startDispatcher(fx, [...RUN, "40"]);
    await eventually("CI", () => lines(fx, "ci").length === 1);

    expect(lines(fx, "slots-in-gate")).toEqual(["1"]);
    expect(slots()).toEqual([]);

    open(fx, "ci-go");
    expect(await d.exited, d.output()).toBe(0);
    expect(head(fx)).toBe("feat: 40");
  });

  it("and takes one again for a gate that runs here after CI, in the round that gets it", async () => {
    const fx = withCi("ci, local");
    const d = startDispatcher(fx, [...RUN, "40"]);
    await eventually("CI", () => lines(fx, "ci").length === 1);
    const other = holdSlot(fx, 1);
    holdSlot(fx, 2);
    open(fx, "ci-go");

    await d.until(WAITS);
    await moreRounds(d, 2);
    expect(waits(d)).toBe(1);
    expect(lines(fx, "slots-in-gate")).toEqual([]);
    expect(d.output()).not.toContain("did not land");

    other.kill("SIGKILL");
    expect(await d.exited, d.output()).toBe(0);
    expect(lines(fx, "slots-in-gate")).toEqual(["1", "2"]);
    expect(head(fx)).toBe("feat: 40");
  });

  it("while the resolver works, and goes on from there once it has one again", async () => {
    const both = `grep -vE '^(<<<<<<<|=======|>>>>>>>)' 40.txt > t; mv t 40.txt`;
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      gate: ["bash", "-c", "echo gate >> ../gates; grep -qx fixed 40.txt"],
      resolve: [
        "bash",
        "-c",
        `n=$(cat ../calls 2>/dev/null | wc -l | tr -d ' '); echo call >> ../calls
until [ -e "../resolver-go-$n" ]; do sleep 0.1; done
if [ "$n" = 0 ]; then ${both}; else echo fixed > 40.txt; fi`,
        "resolver",
      ],
    });
    commitIn(fx.main, "40.txt", "main\n", "main: 40");
    done(fx, 40, "--leave-conflict");
    const d = startDispatcher(fx, [...RUN, "40"]);

    // The resolution: no slot during it, and none to be had after it.
    await eventually("the resolver", () => lines(fx, "calls").length === 1);
    expect(slots()).toEqual([]);
    let other = holdSlot(fx, 1);
    holdSlot(fx, 2);
    open(fx, "resolver-go-0");
    await d.until(WAITS);
    await moreRounds(d, 2);
    expect(lines(fx, "gates")).toEqual([]);

    // Its gates are red, and it still gets the repair a resolution gets.
    other.kill("SIGKILL");
    await d.until("giving the resolver one round with their output");
    await eventually("the repair", () => lines(fx, "calls").length === 2);
    expect(lines(fx, "gates").length).toBe(1);
    expect(slots()).toEqual(["2"]);
    other = holdSlot(fx, 1);
    open(fx, "resolver-go-1");
    await eventually("the second wait", () => waits(d) === 2);
    await moreRounds(d, 2);
    expect(lines(fx, "gates").length).toBe(1);

    other.kill("SIGKILL");
    expect(await d.exited, d.output()).toBe(0);
    expect(lines(fx, "gates").length).toBe(2);
    expect(lines(fx, "calls").length).toBe(2);
    expect(readFileSync(join(fx.main, "40.txt"), "utf8")).toBe("fixed\n");
  });

  it("during the review, which is not paid for twice when the base moved and there is none", async () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      gate: ["bash", "-c", "echo gate >> ../gates"],
      review: [
        "bash",
        "-c",
        `case "$1" in *"faithfully implement"*) echo spec >> ../reviews; ${until(
          "review-go",
        )} ;; esac; echo "VERDICT: PASS"`,
        "reviewer",
      ],
    });
    done(fx, 40);
    const d = startDispatcher(fx, [
      ...["--review", "-y", "--interval", "1"],
      "40",
    ]);
    await eventually("the review", () => lines(fx, "reviews").length === 1);
    expect(slots()).toEqual([]);

    commitIn(fx.main, "other.txt", "x\n", "race: another land");
    const other = holdSlot(fx, 1);
    holdSlot(fx, 2);
    open(fx, "review-go");
    await d.until("rebasing again");
    await d.until(WAITS);
    await moreRounds(d, 2);
    expect(lines(fx, "gates").length).toBe(1);

    other.kill("SIGKILL");
    expect(await d.exited, d.output()).toBe(0);
    expect(d.output()).toContain(
      "review skipped — the new commits on main touch none of #40's files",
    );
    expect(lines(fx, "gates").length).toBe(2);
    expect(lines(fx, "reviews").length).toBe(1);
    expect(head(fx)).toBe("feat: 40");
  });
});
