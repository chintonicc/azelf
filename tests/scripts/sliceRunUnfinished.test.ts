import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unfinishedSessions } from "../../scripts/slice-unfinished";
import {
  type Consumer,
  type Dispatcher,
  fakeSession,
  git,
  makeConsumer,
  sh,
  startDispatcher,
} from "./fixture";
import {
  azelfRelaunch,
  azelfRetry,
  endAfterEach,
  sessions,
} from "./runFixture";

/**
 * A session that ends with 0 and leaves its ticket where it was: red gates, most
 * likely, under a prompt that says to leave the worktree as it is and exit. The run
 * started the next one at once, for as long as it went on.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

const ARGS = ["--auto", "-y", "--no-review", "--interval", "0.5"];
const FINISH =
  'n=${PWD##*-}; echo a > a$n.txt; git add a$n.txt; git commit -qm "feat: $n"; ./scripts/slice-done.sh';
/** Its number, counted per ticket, is in $s, and its prompt is kept. */
const COUNT =
  'n=${PWD##*-}; echo x >> ../started$n; s=$(grep -c x ../started$n); printf "%s" "$1" > ../prompt$n-$s';
const PARKED =
  "✗ #40 is not started again — its session ended twice in a row without finishing: not marked done, no new commit, not handed over.";
const TOLD = "The last session of this ticket left without finishing";

const started = (fx: Consumer, n = 40) =>
  readFileSync(join(fx.root, `started${n}`), "utf8").match(/x/g)?.length ?? 0;
const prompt = (fx: Consumer, s: number) =>
  readFileSync(join(fx.root, `prompt40-${s}`), "utf8");

describe("a session that leaves without finishing", () => {
  it("is started once more, then its slice is parked, and the next ticket lands", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 500,
      agent: [
        "bash",
        "-c",
        `${COUNT}; if [ $n = 40 ]; then echo $s > "half done.txt"; ./scripts/slice-finished.sh --stuck -m "the suite is red"; exit 0; fi; ${FINISH}`,
        "agent",
      ],
    });
    const fx = c;
    d = startDispatcher(fx, [...ARGS, "--max", "1", "40", "41"]);
    await d.until("nothing can advance — every open slice is parked.");
    expect(await d.exited).toBe(1);

    const out = d.output();
    expect(started(fx)).toBe(2);
    const parked = out.indexOf(PARKED);
    expect(parked, out).toBeGreaterThanOrEqual(0);
    const line = out.slice(parked, out.indexOf("\n", parked));
    expect(line).toContain('Uncommitted: "half done.txt".');
    expect(line).toContain("The last one said: the suite is red");
    expect(line).toContain("look at git status and git diff in its worktree");
    expect(out.slice(parked)).toContain(`     worktree: ${fx.wt(40)}\n`);
    expect(out).toContain(
      "parked — started again when its branch moves, or now with: azelf retry 40",
    );
    expect(out.indexOf("started #41")).toBeGreaterThan(parked);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: 41");
    expect(existsSync(join(fx.wt(40), "half done.txt"))).toBe(true);
    // There is nothing in it to land.
    expect(out).not.toContain("To land one without the review");

    expect(prompt(fx, 1)).not.toContain(TOLD);
    expect(prompt(fx, 2)).toContain(TOLD);
  });

  it("is not parked while each one commits something", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 300,
      agent: [
        "bash",
        "-c",
        `${COUNT}; [ $s -lt 5 ] || { rm -f open.txt; ${FINISH}; exit 0; }
echo $s > part$s.txt; git add part$s.txt; git commit -qm "feat: part $s"; echo $s > open.txt`,
        "agent",
      ],
    });
    const fx = c;
    d = startDispatcher(fx, [...ARGS, "40"]);
    await d.until("plan complete");

    expect(started(fx)).toBe(5);
    expect(d.output()).not.toContain("is not started again");
    expect(prompt(fx, 5)).not.toContain(TOLD);
  });

  it("is taken up again by azelf retry, azelf relaunch and a session started by hand", async () => {
    c = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      launch: true,
      startingGraceMs: 300,
      agent: [
        "bash",
        "-c",
        `${COUNT}; [ ! -e ../go ] || { rm -f open.txt; ${FINISH}; exit 0; }; echo $s > open.txt`,
        "agent",
      ],
    });
    const fx = c;
    // Keeps the run going while #40 is parked.
    sessions.push(fakeSession(fx, 41));
    d = startDispatcher(fx, [...ARGS, "--max", "2", "40", "41"]);
    const parks = (n: number) =>
      d?.until(new RegExp(`(is not started again[\\s\\S]*){${n}}`));
    await parks(1);
    expect(started(fx)).toBe(2);

    expect(azelfRetry(fx, "40").code).toBe(0);
    await d.until("#40: retry requested — taking it up again.");
    await parks(2);
    expect(started(fx)).toBe(4);
    // Still true of the session before it, though the count began again.
    expect(prompt(fx, 3)).toContain(TOLD);

    expect(azelfRelaunch(fx, "40").code).toBe(0);
    await d.until("#40: relaunch requested — opening a session.");
    await parks(3);
    expect(started(fx)).toBe(6);

    writeFileSync(join(fx.root, "go"), "");
    sh(fx.main, "./scripts/slice-session.sh 40 --self-land || [ $? -eq 86 ]");
    await d.until("landing #40");
    await d.until("1 open — ");
    expect(started(fx)).toBe(7);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: 40");
  });

  it("is not counted when it waits for the DB lock", async () => {
    c = makeConsumer({
      lockPaths: ["db"],
      worktrees: [40, 44],
      remote: true,
      launch: true,
      startingGraceMs: 300,
      // The first leaves, the second is refused the lock, the third finishes.
      agent: [
        "bash",
        "-c",
        `${COUNT}; echo $s > open.txt; case $s in 1) ;; 2) ./scripts/db-lock.sh claim ;; *) rm open.txt; ${FINISH} ;; esac; exit 0`,
        "agent",
      ],
    });
    const fx = c;
    sh(fx.wt(44), "./scripts/db-lock.sh claim");
    d = startDispatcher(fx, [...ARGS, "40"]);
    await d.until("waiting for it: #40 — relaunched when it frees");
    expect(started(fx)).toBe(2);
    expect(unfinishedSessions(fx.wt(40))).toBe(1);
    sh(fx.wt(44), "./scripts/db-lock.sh release");
    await d.until("plan complete");

    expect(started(fx)).toBe(3);
    expect(d.output()).not.toContain("is not started again");
  });

  it("is not parked without --auto", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 300,
      agent: ["bash", "-c", `${COUNT}; echo $s > open.txt`, "agent"],
    });
    d = startDispatcher(c, ["-y", "--interval", "0.5", "40"]);
    await d.until(/(started #40[\s\S]*){4}/);
    expect(d.output()).not.toContain("is not started again");
  });
});
