import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  type Consumer,
  type Dispatcher,
  commitIn,
  git,
  makeConsumer,
  runDispatcher,
  sh,
  startAzelf,
} from "./fixture";
import { azelfRelaunch, endAfterEach } from "./runFixture";

/**
 * Gates that a rebase turned red, with nothing in conflict.
 */

let d: Dispatcher | undefined;
endAfterEach(() => {
  d = undefined;
});

/**
 * Two slices that break each other without a conflict: main has a list entry
 * the slice made obsolete. The gate is red only with both files there, so each
 * of them is green on its own.
 */
describe("gates red after a rebase without a conflict", () => {
  const BOTH = [
    "bash",
    "-c",
    'echo "checking the list"; if [ -f a.txt ] && [ -f b.txt ]; then echo "stale entry: b"; exit 1; fi',
  ];
  const FIX = "git rm -q b.txt && git commit -qm 'fix: the stale entry'";
  /** What the new session does first: keep what it was given to read. */
  const SEEN = `echo session >> ../events
printf "%s" "$1" > ../prompt
cp .slice-ticket.md ../ticket-seen
cp .slice-reviews/last-block.md ../finding-seen
git status --porcelain > ../status-seen`;
  const FINDING = ".slice-reviews/last-block.md";
  const RED = "✗ #40 did not land — the gates are red";
  const RELAUNCH = "sent back to a session with: azelf relaunch 40";

  /** #40 done on the old base; main moves by b.txt and a change to shared.txt. */
  const broken = (
    opts: Parameters<typeof makeConsumer>[0] = {},
    done = true,
  ) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      gate: BOTH,
      agent: [
        "bash",
        "-c",
        `${SEEN}\n${FIX}\n./scripts/slice-done.sh`,
        "agent",
      ],
      launch: true,
      startingGraceMs: 1_000,
      ...opts,
    });
    commitIn(fx.main, "shared.txt", "1\n2\n3\n4\n5\n6\n7\n", "base: shared");
    git(fx.main, "push", "-q", "origin", "main");
    git(fx.wt(40), "rebase", "-q", "main");
    writeFileSync(join(fx.wt(40), "shared.txt"), "one\n2\n3\n4\n5\n6\n7\n");
    git(fx.wt(40), "add", "shared.txt");
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    if (done) sh(fx.wt(40), "./scripts/slice-done.sh");
    commitIn(fx.main, "b.txt", "b\n", "feat: the entry");
    commitIn(
      fx.main,
      "shared.txt",
      "1\n2\n3\n4\n5\n6\nseven\n",
      "feat: the last line",
    );
    return fx;
  };
  const AUTO = ["--auto", "-y", "--no-review", "--interval", "1", "40"];
  const seen = (fx: Consumer, name: string) =>
    readFileSync(join(fx.root, name), "utf8");
  const count = (out: string, text: string) => out.split(text).length - 1;
  /** Replaces the fixture's one gate with `gate`, as source text. */
  const setGate = (fx: Consumer, gate: string) => {
    const config = join(fx.main, "slice.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /gates: \[.*\],/,
        () => `gates: [${gate}],`,
      ),
    );
    git(fx.main, "commit", "-qam", "chore: the gate");
  };
  const parkedAsBefore = (fx: Consumer, r: { out: string; code: number }) => {
    expect(r.out).toContain(RED);
    expect(r.out).not.toContain("goes back to a session");
    expect(r.out).not.toContain("starting #40");
    expect(r.code).toBe(1);
    expect(existsSync(join(fx.wt(40), ".slice-ready-to-land"))).toBe(true);
    expect(existsSync(`${fx.wt(40)}-gate-on-base`)).toBe(false);
  };

  it("sends it back to a session once, with the gate's output, and lands what that session fixed", () => {
    const fx = broken();

    const r = runDispatcher(fx, AUTO);

    expect(r.out).toMatch(
      /red after a rebase without a conflict — running `bash -c .*` on main alone \([0-9a-f]{7}\) …/,
    );
    expect(r.out).toMatch(/ {4}on main: ✓ `bash -c .*checking the list\n/);
    expect(r.out).toMatch(
      /↩ #40 goes back to a session, once: `bash -c .*` is red after the rebase and green on main alone\. Its output is in \S+\/\.slice-reviews\/last-block\.md\./,
    );
    expect(r.out).not.toContain(RED);
    expect(r.code).toBe(0);
    expect(seen(fx, "events")).toBe("session\n");
    expect(existsSync(join(fx.main, "b.txt"))).toBe(false);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe(
      "fix: the stale entry",
    );

    const finding = seen(fx, "finding-seen");
    expect(finding).toMatch(/^# Red gates — #40 t\n/);
    expect(finding).toContain("checking the list\nstale entry: b");
    expect(finding).toContain(
      "On main alone, without this slice, the gate is green",
    );
    // Only the commit that touches a file of the slice's, with that file.
    expect(finding).toMatch(
      /\n- [0-9a-f]+ feat: the last line\n {4}shared\.txt\n/,
    );
    expect(finding).not.toContain("feat: the entry");
    expect(finding).toMatch(/`git log [0-9a-f]{12}\.\.[0-9a-f]{12}`/);
    expect(seen(fx, "prompt")).toContain(
      "The last land of this slice stopped on a red gate. What the gate said, and what the rebase brought in, is in .slice-reviews/last-block.md",
    );
    expect(seen(fx, "prompt")).not.toContain("refused by the spec review");
    expect(seen(fx, "ticket-seen")).toContain(
      `The last land of this slice stopped on a red gate. What it said is in ${FINDING}`,
    );
    expect(seen(fx, "status-seen")).toBe("");
    // Gone once the gates were green: a later relaunch must not find it.
    expect(existsSync(join(fx.main, ".slice-reviews", "gates-40.md"))).toBe(
      false,
    );
  });

  it("parks when the gates are red again after the session, also when the base moved again", () => {
    // The session fixes nothing, and main moves under it: every condition but
    // "once" holds a second time.
    const fx = broken({
      agent: [
        "bash",
        "-c",
        `${SEEN}
(cd ../repo && git commit -q --allow-empty -m "main: moved")
./scripts/slice-done.sh`,
        "agent",
      ],
    });

    const r = runDispatcher(fx, AUTO);

    expect(count(r.out, "goes back to a session, once")).toBe(1);
    expect(r.out).toContain(
      "#40 was sent back to a session for red gates once already",
    );
    expect(r.out).toContain(RED);
    expect(r.out).toContain(RELAUNCH);
    expect(count(r.out, "on main alone (")).toBe(1);
    expect(seen(fx, "events")).toBe("session\n");
    expect(r.code).toBe(1);
  });

  it("parks when the gate is red on the base too, and says so", () => {
    const fx = broken({
      gate: [
        "bash",
        "-c",
        'if [ -f b.txt ]; then echo "b is broken"; exit 1; fi',
      ],
    });

    const r = runDispatcher(fx, AUTO);

    parkedAsBefore(fx, r);
    expect(r.out).toMatch(
      /#40 did not land — the gates are red — `bash -c .*` is also red on main\n/,
    );
  });

  it("parks when the base cannot be judged: the install fails there", () => {
    // The slice's own worktree is never installed here, only the checkout.
    const fx = broken({ configExtra: 'install: ["false"],' });

    const r = runDispatcher(fx, AUTO);

    parkedAsBefore(fx, r);
    expect(r.out).toMatch(
      /#40 is not sent back to a session — `bash -c .*` could not be judged on main: the install failed there/,
    );
    expect(r.out).not.toContain("also red on");
  });

  it("parks when the gate has nothing to run on the base: only the slice has the file", () => {
    const fx = broken();
    setGate(
      fx,
      `{ name: "lint", run: (ctx) => { const f = ctx.changedFiles.filter((p) => p === "a.txt" && existsSync(ctx.worktree + "/" + p)); return !f.length || ctx.exec(["false"], ctx.worktree).ok ? { ok: true } : { ok: false, why: "\`lint\` failed" }; } }`,
    );

    const r = runDispatcher(fx, AUTO);

    parkedAsBefore(fx, r);
    expect(r.out).toContain(
      "`lint` could not be judged on main: it ran no command there",
    );
  });

  it("parks on red CI without asking the base: it judges a pushed commit", () => {
    const fx = broken();
    setGate(
      fx,
      `{ name: "CI: Tests", landOnly: true, run: () => ({ ok: false, why: "CI: \`Tests\` is failure" }) }`,
    );

    const r = runDispatcher(fx, AUTO);

    parkedAsBefore(fx, r);
    expect(r.out).toContain(
      "`CI: Tests` could not be judged on main: it judges a pushed commit",
    );
  });

  it("parks a gate that was unavailable as ci, and does not run it on the base", () => {
    const fx = broken();
    setGate(
      fx,
      `{ name: "CI: Tests", landOnly: true, run: () => ({ ok: false, unavailable: true, why: "CI: \`Tests\` did not start" }) }`,
    );

    const r = runDispatcher(fx, AUTO);

    expect(r.out).toContain("✗ #40 did not land — CI: `Tests` did not start");
    expect(r.out).toContain("once CI runs again");
    expect(r.out).not.toContain("on main alone");
    expect(r.out).not.toContain("goes back to a session");
    expect(r.out).not.toContain(RELAUNCH);
    expect(r.code).toBe(1);
  });

  it("parks without --auto, names azelf relaunch, and that carries the same file", () => {
    const fx = broken();

    const r = runDispatcher(fx, ["-y", "--interval", "1", "40"]);

    parkedAsBefore(fx, r);
    expect(r.out).not.toContain("on main alone");
    expect(r.out).toContain(
      `parked (non-interactive) — retried when its branch moves, when main moves, or now with: azelf retry 40; ${RELAUNCH}`,
    );

    const back = azelfRelaunch(fx, "40");

    expect(back.code).toBe(0);
    expect(back.out).toContain(
      `with what the red gates said in ${fx.wt(40)}/${FINDING}.`,
    );
    const finding = readFileSync(join(fx.wt(40), FINDING), "utf8");
    expect(finding).toContain("stale entry: b");
    expect(finding).toContain("feat: the last line");
    expect(finding).not.toContain("On main alone");
  });

  it("parks a slice whose session did not declare it done", () => {
    const fx = broken({}, false);

    const r = runDispatcher(fx, AUTO);

    expect(r.out).toContain(RED);
    expect(r.out).not.toContain("on main alone");
    expect(r.out).not.toContain("goes back to a session");
    expect(r.code).toBe(1);
  });

  it("parks when the land did not rebase it", () => {
    const fx = broken();
    git(fx.wt(40), "rebase", "-q", "main");

    const r = runDispatcher(fx, AUTO);

    parkedAsBefore(fx, r);
    expect(r.out).not.toContain("on main alone");
  });

  /**
   * A land that ended after its rebase leaves the branch on the base. The next
   * one has to know what the rebase brought in all the same.
   */
  describe("after a land that ended between its rebase and its gates", () => {
    const base = (fx: Consumer) =>
      git(fx.wt(40), "merge-base", "main", "ticket/40");
    const recordOf = (fx: Consumer) =>
      git(
        fx.wt(40),
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "azelf-land-base",
      );
    const sentBack = (fx: Consumer, from: string) => {
      const r = runDispatcher(fx, AUTO);

      expect(r.out).toContain("↩ #40 goes back to a session, once");
      expect(r.code, r.out).toBe(0);
      const finding = seen(fx, "finding-seen");
      expect(finding).toContain(`git log ${from.slice(0, 12)}..`);
      expect(finding).toContain("feat: the last line");
      expect(git(fx.main, "log", "-1", "--format=%s")).toBe(
        "fix: the stale entry",
      );
    };

    it("sends it back when that land was stopped during the gates", async () => {
      const fx = broken({
        gate: [
          "bash",
          "-c",
          `if [ -f ../hang ]; then : > ../hanging; sleep 60; fi; ${BOTH[2]}`,
        ],
      });
      const from = base(fx);
      writeFileSync(join(fx.root, "hang"), "");
      d = startAzelf(fx, ["run", ...AUTO], { group: true });
      // Not on the line "running 1 gate": it is printed before the gate is
      // started, and a gate that did not get the signal runs to its end.
      const end = Date.now() + WAIT_LIMIT_MS;
      while (!existsSync(join(fx.root, "hanging"))) {
        if (Date.now() > end) {
          throw new Error(`the gate never started:\n${d.output()}`);
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      process.kill(-d.pid, "SIGINT");
      await d.exited;
      expect(d.output()).not.toContain("goes back to a session");
      expect(base(fx)).toBe(git(fx.main, "rev-parse", "main"));
      rmSync(join(fx.root, "hang"));

      sentBack(fx, from);
    });

    /** A first land that rebased #40 and parked on its install. */
    const parkedOnInstall = () => {
      const fx = broken({
        configExtra: 'install: ["bash", "-c", "[ ! -f ../net-down ]"],',
      });
      const from = base(fx);
      commitIn(
        fx.main,
        "package.json",
        '{ "name": "fx", "version": "2.0.0" }\n',
        "chore: a dependency",
      );
      writeFileSync(join(fx.root, "net-down"), "");
      const r = runDispatcher(fx, AUTO);
      expect(r.out).toContain("failed after the rebase");
      expect(r.out).not.toContain("goes back to a session");
      expect(base(fx)).toBe(git(fx.main, "rev-parse", "main"));
      rmSync(join(fx.root, "net-down"));
      return { fx, from };
    };

    it("sends it back when that land parked on a failed install", () => {
      const { fx, from } = parkedOnInstall();
      sentBack(fx, from);
    });

    it("counts from before the first of two rebases", () => {
      const { fx, from } = parkedOnInstall();
      commitIn(fx.main, "c.txt", "c\n", "feat: c");
      sentBack(fx, from);
    });

    it("parks when a person rebased it by hand since", () => {
      const { fx } = parkedOnInstall();
      commitIn(fx.main, "c.txt", "c\n", "feat: c");
      git(fx.wt(40), "rebase", "-q", "main");

      const r = runDispatcher(fx, AUTO);

      parkedAsBefore(fx, r);
      expect(r.out).not.toContain("on main alone");
    });

    it("forgets it when the slice is marked done again, and when it goes back", () => {
      const { fx } = parkedOnInstall();
      expect(existsSync(recordOf(fx))).toBe(true);
      sh(fx.wt(40), "./scripts/slice-done.sh");
      expect(existsSync(recordOf(fx))).toBe(false);
      parkedAsBefore(fx, runDispatcher(fx, AUTO));

      writeFileSync(recordOf(fx), "x\ny\n");
      expect(azelfRelaunch(fx, "40").code).toBe(0);
      expect(existsSync(recordOf(fx))).toBe(false);
    });
  });

  /** What the first session said must reach the ticket from the second one. */
  describe("and the report of the session it is taken from", () => {
    const reporting = (done: string) => {
      const fx = broken(
        {
          agent: [
            "bash",
            "-c",
            `${SEEN}\ncp .slice-reviews/earlier-reports.md ../reports-seen\n${FIX}\n${done}`,
            "agent",
          ],
        },
        false,
      );
      sh(
        fx.wt(40),
        "./scripts/slice-done.sh -m 'Built A. Still to do by a person: rotate the key.'",
      );
      const first = git(fx.wt(40), "rev-parse", "--short=7", "HEAD");
      return {
        fx,
        earlier: `### From the session that finished at \`${first}\`, before the slice went back\n\nBuilt A. Still to do by a person: rotate the key.\n`,
      };
    };

    it("is on the ticket after a bare slice-done.sh, and the new session can read it", () => {
      const { fx, earlier } = reporting("./scripts/slice-done.sh");

      const r = runDispatcher(fx, AUTO);

      expect(r.code, r.out).toBe(0);
      expect(count(r.out, "goes back to a session, once")).toBe(1);
      expect(
        readFileSync(fx.closeFile, "utf8").endsWith(
          `\n\n## Report\n\n${earlier}`,
        ),
      ).toBe(true);
      expect(seen(fx, "reports-seen")).toBe(earlier);
      for (const told of ["prompt", "ticket-seen"]) {
        expect(seen(fx, told)).toContain(
          "What earlier sessions of this ticket reported is in .slice-reviews/earlier-reports.md",
        );
      }
      expect(seen(fx, "status-seen")).toBe("");
    });

    it("comes before the second session's report", () => {
      const { fx, earlier } = reporting(
        "git rev-parse --short=7 HEAD > ../second\n./scripts/slice-done.sh -m 'Removed the stale entry.'",
      );

      const r = runDispatcher(fx, AUTO);

      expect(r.code, r.out).toBe(0);
      expect(
        readFileSync(fx.closeFile, "utf8").endsWith(
          `\n\n## Report\n\n${earlier}\n### From the session that finished at \`${seen(
            fx,
            "second",
          ).trim()}\`\n\nRemoved the stale entry.\n`,
        ),
      ).toBe(true);
    });
  });
});
