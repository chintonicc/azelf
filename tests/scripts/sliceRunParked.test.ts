import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  type Consumer,
  type Dispatcher,
  commitIn,
  fakeSession,
  git,
  makeConsumer,
  runDispatcher,
  sh,
  shResult,
  startDispatcher,
} from "./fixture";
import {
  azelfRelaunch,
  azelfRetry,
  endAfterEach,
  holdClaim,
  moreRounds,
  sessions,
} from "./runFixture";

/**
 * A parked slice, and what brings it back: a retry or a relaunch.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * A parked slice retries when what it failed on changes, not only when its
 * branch moves. Ticket 41 holds a live session throughout, so the run keeps
 * polling instead of stopping on "every open slice is parked".
 */
describe("a parked slice", () => {
  const parkedRun = (
    opts: Parameters<typeof makeConsumer>[0],
    args: string[] = [],
  ) => {
    const fx = makeConsumer({ worktrees: [40, 41], remote: true, ...opts });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    sessions.push(fakeSession(fx, 41));
    c = fx;
    d = startDispatcher(fx, [...args, "-y", "--interval", "1", "40", "41"]);
    return { c: fx, d };
  };

  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** `text` at least `n` times. */
  const seen = (text: string, n: number) =>
    new RegExp(`(${esc(text)}[\\s\\S]*){${n}}`);
  const count = (out: string, text: string) => out.split(text).length - 1;

  const RED = "✗ #40 did not land — the gates are red";
  /** 41 still running, 40 gone: the round line once 40 has landed. */
  const LANDED = "1 running · 0 blocked · 1 open —";

  it("retries red gates when main moves, with nothing committed to the branch", async () => {
    const { c, d } = parkedRun({ gate: ["test", "-f", "fixed.txt"] });
    await d.until(
      "parked (non-interactive) — retried when its branch moves, when main moves, or now with: azelf retry 40",
    );

    commitIn(c.main, "fixed.txt", "fixed\n", "fix: fixed.txt");
    await d.until(
      "main moved since #40 was parked — retrying (automatic retry 1 of 2).",
    );
    await d.until(LANDED);

    expect(git(c.main, "log", "--format=%s", "-3")).toBe(
      "feat: a\nfix: fixed.txt\ninit",
    );
    expect(readFileSync(c.closeFile, "utf8")).toContain("40\n");
  });

  it("rebases a land that lost the fast-forward race again, and lands it", () => {
    // The gate stands in for another dispatcher: the first time it runs, it
    // lands a commit on main, after this slice was rebased and before it lands.
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      gate: [
        "bash",
        "-c",
        "[ -e ../raced ] || { touch ../raced && git -C ../repo commit -q --allow-empty -m 'race: another land'; }",
      ],
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["-y", "--interval", "1", "40"]);

    expect(r.out).toContain("it has diverged");
    expect(r.out).toMatch(
      /#40: main moved while it was being gated \(now [0-9a-f]{7}\) — rebasing again\n/,
    );
    expect(r.out).not.toContain("parked");
    expect(r.code).toBe(0);
    expect(git(c.main, "log", "--format=%s", "-3")).toBe(
      "feat: a\nrace: another land\ninit",
    );
  });

  it("sends a BLOCK back to a session when the ticket is edited, with the ticket and the finding", async () => {
    // Blocks until the ticket body says FIXED. Each step adds a line to one
    // file, next to the worktree, so the order is what the test reads.
    const review = `echo review >> ../events
case "$1" in *FIXED*) echo "VERDICT: PASS" ;; *) echo "the screen is missing"; echo "VERDICT: BLOCK" ;; esac`;
    const agent = `echo session >> ../events
printf "%s" "$1" > ../prompt
cp .slice-ticket.md ../ticket-seen
cp .slice-reviews/last-block.md ../finding-seen
git status --porcelain > ../status-seen`;
    const { c, d } = parkedRun(
      {
        review: ["bash", "-c", review, "reviewer"],
        gate: ["bash", "-c", "echo gate >> ../events"],
        agent: ["bash", "-c", agent, "agent"],
        launch: true,
        body: "build a",
      },
      ["--auto"],
    );
    const seenFile = (name: string) => readFileSync(join(c.root, name), "utf8");
    await d.until(
      "parked (non-interactive) — retried when its branch moves, or now with: azelf retry 40; sent back to a session when the ticket is edited, or now with: azelf relaunch 40",
    );
    await d.until(seen("parked (non-interactive)", 1));
    await moreRounds(d, 3);
    // An unchanged ticket is not reviewed again.
    expect(seenFile("events")).toBe("gate\nreview\nreview\n");
    // The ✗ line names the way back, and the review file right under it.
    expect(d.output()).toMatch(
      /#40 not landed — spec review says BLOCK\. Send it back to a session with the finding \(azelf relaunch 40\).*\n {5}review: \S+\/\.slice-reviews\/ticket-40\.md\n/,
    );

    c.setTicket("40", { body: "build a — FIXED" });
    await d.until(
      "#40: the ticket was edited since the BLOCK — sending it back to a session with the finding.",
    );
    await d.until(LANDED);

    // The session comes first: no gate or review of unchanged code against
    // the new ticket. The land after it is the ordinary one.
    expect(seenFile("events")).toBe(
      "gate\nreview\nreview\nsession\ngate\nreview\nreview\n",
    );
    expect(seenFile("prompt")).toContain(
      "The last land of this slice was refused by the spec review. Its finding is in .slice-reviews/last-block.md in this worktree",
    );
    expect(seenFile("ticket-seen")).toContain("build a — FIXED");
    expect(seenFile("finding-seen")).toContain("the screen is missing");
    expect(seenFile("status-seen")).toBe("");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
    // The passing review did not replace the BLOCK that parked it.
    const report = readFileSync(
      join(c.main, ".slice-reviews", "ticket-40.md"),
      "utf8",
    );
    expect(count(report, "# Review — #40")).toBe(1);
    expect(report).toMatch(
      /## Attempt 1 — [\d-]+ \d\d:\d\d\n\n### Spec\n[\s\S]*VERDICT: BLOCK[\s\S]*## Attempt 2 — [\d-]+ \d\d:\d\d\n\n### Spec\n[\s\S]*VERDICT: PASS/,
    );
  });

  it("a new comment after a BLOCK counts as an edit, and both the session and the review read it", async () => {
    const review = `printf "%s" "$1" >> ../review-prompts
case "$1" in *CORRECTED*) echo "VERDICT: PASS" ;; *) echo "VERDICT: BLOCK" ;; esac`;
    const { c, d } = parkedRun(
      {
        review: ["bash", "-c", review, "reviewer"],
        agent: ["bash", "-c", "cp .slice-ticket.md ../ticket-seen", "agent"],
        launch: true,
        threads: true,
        body: "build a",
      },
      ["--auto"],
    );
    await d.until("sent back to a session when the ticket is edited");

    c.setTicket("40", {
      comments: [{ author: "alex", at: "then", body: "CORRECTED: as it is" }],
    });
    await d.until(
      "#40: the ticket was edited since the BLOCK — sending it back",
    );
    await d.until(LANDED);

    expect(readFileSync(join(c.root, "ticket-seen"), "utf8")).toContain(
      "CORRECTED: as it is",
    );
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("comments that cannot be read do not read as an edit", async () => {
    const { c, d } = parkedRun(
      {
        review: ["bash", "-c", 'echo "VERDICT: BLOCK"', "reviewer"],
        threads: true,
        body: "build a",
      },
      ["--auto"],
    );
    await d.until("sent back to a session when the ticket is edited");

    c.setTicket("40", { unreadable: true });
    await moreRounds(d, 3);
    expect(d.output()).not.toContain("the ticket was edited since the BLOCK");
  });

  it("a review that could not run has no finding: an edited ticket reviews again", async () => {
    const review = `case "$1" in *FIXED*) echo "VERDICT: PASS" ;; *) echo "no reviewer" >&2; exit 1 ;; esac`;
    const { c, d } = parkedRun(
      {
        review: ["bash", "-c", review, "reviewer"],
        launch: true,
        body: "build a",
      },
      ["--auto"],
    );
    await d.until(
      "parked (non-interactive) — retried when its branch moves, when the ticket is edited, or now with: azelf retry 40; sent back to a session with: azelf relaunch 40",
    );

    c.setTicket("40", { body: "build a — FIXED" });
    await d.until("#40: the ticket was edited since the BLOCK — retrying.");
    await d.until(LANDED);

    expect(d.output()).not.toContain("starting #40");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("azelf relaunch opens a session for a parked slice in the running dispatcher", async () => {
    // Red until the session has run: it leaves ../ok next to the worktree.
    const { c, d } = parkedRun(
      {
        gate: ["test", "-f", "../ok"],
        agent: [
          "bash",
          "-c",
          "echo session >> ../events; touch ../ok",
          "agent",
        ],
        launch: true,
      },
      ["--auto", "--no-review"],
    );
    await d.until(RED);

    const r = azelfRelaunch(c, "40");
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `#40 goes back to a session, with what the red gates said in ${c.wt(
        40,
      )}/.slice-reviews/last-block.md.`,
    );
    expect(r.out).toContain(
      `the running dispatcher (pid ${d.pid}) opens it next round`,
    );
    await d.until("#40: relaunch requested — opening a session.");
    await d.until(LANDED);

    expect(readFileSync(join(c.root, "events"), "utf8")).toBe("session\n");
    expect(count(d.output(), RED)).toBe(1);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("does not stop the run while a parked slice is due a retry", () => {
    // No session holds the run open here: 42's land is what moves main, in
    // the same round that leaves every open slice parked.
    c = makeConsumer({
      worktrees: [40, 42],
      remote: true,
      gate: ["test", "-f", "fixed.txt"],
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    commitIn(c.wt(42), "fixed.txt", "fixed\n", "fix: fixed.txt");
    sh(c.wt(42), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["-y", "--interval", "1", "40", "42"]);

    expect(r.out).toContain(RED);
    expect(r.out).toContain(
      "main moved since #40 was parked — retrying (automatic retry 1 of 2).",
    );
    expect(r.out).not.toContain("nothing can advance");
    expect(r.out).toContain("plan complete");
    expect(r.code).toBe(0);
  });

  it("retries on azelf retry, and consumes the request", async () => {
    // Passes once ../ok exists next to the worktree, outside any repo.
    const { c, d } = parkedRun({ gate: ["test", "-f", "../ok"] });
    await d.until(RED);

    const r = azelfRetry(c, "40");
    expect(r.out).toContain(
      `the running dispatcher (pid ${d.pid}) retries #40 next round`,
    );
    expect(r.code).toBe(0);
    await d.until("#40: retry requested — retrying the land.");
    // Consumed: parked again, and three round lines later no third attempt.
    await d.until(seen(RED, 2));
    await moreRounds(d, 3);
    expect(count(d.output(), RED)).toBe(2);
    expect(existsSync(join(c.wt(40), ".slice-retry"))).toBe(false);

    writeFileSync(join(c.root, "ok"), "");
    azelfRetry(c, "40");
    await d.until(LANDED);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  /**
   * consumer-b's Backend #246: the account was out of Actions minutes, no CI
   * job started, and two green slices parked as "the gates are red", then
   * retried on every base move for the same answer. The gate here passes once
   * `ci-back` exists, as CI would once the account is fixed.
   */
  const CI_DOWN =
    '✗ #40 did not land — CI: `Tests` did not start on abc1234 — GitHub: "out of minutes"';
  /** A consumer whose one gate is CI that does not start until `<root>/ci-back` exists. */
  const ciDown = (worktrees: number[]) => {
    const fx = makeConsumer({ worktrees, remote: true, gate: ["true"] });
    const back = join(fx.root, "ci-back");
    const config = join(fx.main, "slice.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /gates: \[.*\],/,
        `gates: [{ name: "CI: Tests", landOnly: true, run: (ctx) => ctx.exec(["test", "-f", ${JSON.stringify(
          back,
        )}], ctx.worktree).ok ? { ok: true } : { ok: false, unavailable: true, why: 'CI: \`Tests\` did not start on abc1234 — GitHub: "out of minutes"' } }],`,
      ),
    );
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return { fx, back };
  };

  it("parks a slice CI could not judge as ci, and does not retry it when main moves", async () => {
    const { fx, back } = ciDown([40, 41]);
    sessions.push(fakeSession(fx, 41));
    c = fx;
    d = startDispatcher(fx, ["-y", "--interval", "1", "40", "41"]);
    await d.until(CI_DOWN);
    await d.until(
      "parked (non-interactive) — retried when its branch moves, or now with: azelf retry 40 once CI runs again",
    );

    commitIn(fx.main, "m1.txt", "1\n", "main: 1");
    await d.until(seen(CI_DOWN, 1));
    await moreRounds(d, 3);
    expect(d.output()).not.toContain("retrying (automatic retry");
    expect(d.output()).not.toContain("the gates are red");
    expect(count(d.output(), CI_DOWN)).toBe(1);

    writeFileSync(back, "");
    azelfRetry(fx, "40");
    await d.until(LANDED);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("says at the end that a slice waits for CI, not for a fix", () => {
    const { fx } = ciDown([40]);
    c = fx;
    const r = runDispatcher(fx, ["-y", "--interval", "1", "40"]);

    expect(r.out).toContain(CI_DOWN);
    expect(r.out).toContain(
      "nothing can advance — every open slice is parked.",
    );
    expect(r.out).toContain(
      "#40 waits for CI, not for a fix: CI did not start, so nothing in it was judged. Once CI runs again, the last command below tries it again. To land without CI instead:",
    );
    expect(r.out).toMatch(
      /To land without CI instead:\n\n {4}\S.* run -y --interval 1 --no-ci 40\n/,
    );
    expect(r.code).toBe(1);
  });

  it("stops counting a ticket closed outside the run", async () => {
    const { c, d } = parkedRun({ gate: ["false"] });
    await d.until("· 1 parked");

    c.setTicket("40", { state: "closed" });
    await d.until("#40 was closed outside this run — no longer parked");
    await d.until(LANDED);
    c.setTicket("41", { state: "closed" });
    await d.until("plan complete");

    expect(await d.exited).toBe(0);
    expect(d.output()).not.toContain("── parked");
  });

  it("does not relaunch a slice --auto read as finished once it has parked", async () => {
    // No slice-done.sh: under --auto, commits and no session read as done.
    c = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      agent: ["true"],
      gate: ["false"],
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sessions.push(fakeSession(c, 41));
    d = startDispatcher(c, ["--auto", "-y", "--interval", "1", "40", "41"]);
    await d.until(RED);
    await d.until(seen(RED, 1));
    await moreRounds(d, 3);

    expect(d.output()).not.toContain("starting #40");
    expect(d.output()).not.toContain("prepping #40");
    expect(count(d.output(), RED)).toBe(1);
  });

  it("retries red gates twice as main moves, then stays parked", async () => {
    const { c, d } = parkedRun({ gate: ["false"] });
    await d.until(RED);

    commitIn(c.main, "m1.txt", "1\n", "main: 1");
    await d.until("retrying (automatic retry 1 of 2)");
    await d.until(seen(RED, 2));
    commitIn(c.main, "m2.txt", "2\n", "main: 2");
    await d.until("retrying (automatic retry 2 of 2)");
    await d.until(
      "parked (non-interactive) — retried when its branch moves, or now with: azelf retry 40",
    );
    commitIn(c.main, "m3.txt", "3\n", "main: 3");
    await d.until(seen("staying parked", 1));
    await moreRounds(d, 3);

    expect(d.output()).toContain(
      "main moved, and #40 has had its 2 automatic retries at this branch head — staying parked.",
    );
    expect(count(d.output(), RED)).toBe(3);
    expect(count(d.output(), "staying parked")).toBe(1);
  });
});

describe("azelf retry", () => {
  it("refuses a ticket with no worktree", () => {
    c = makeConsumer({});
    const r = azelfRetry(c, "99");
    expect(r.out).toContain("#99: no worktree at");
    expect(r.code).toBe(1);
  });

  it("names the running dispatcher that has the ticket, or says none does", () => {
    c = makeConsumer({ worktrees: [40] });
    expect(azelfRetry(c, "40").out).toContain(
      "no running dispatcher has #40 — azelf run --auto 40 starts one",
    );

    holdClaim(c, "40", process.pid, "azelf run -y --auto 40");
    const r = azelfRetry(c, "40");
    expect(r.out).toContain(
      `the running dispatcher (pid ${process.pid}) retries #40 next round`,
    );
    expect(r.code).toBe(0);
    expect(existsSync(join(c.wt(40), ".slice-retry"))).toBe(true);
  });
});

describe("azelf relaunch", () => {
  /** Two attempts on file for #40, in the review's own shape. */
  const reviewed = (fx: Consumer, spec: string) => {
    mkdirSync(join(fx.main, ".slice-reviews"), { recursive: true });
    writeFileSync(
      join(fx.main, ".slice-reviews", "ticket-40.md"),
      `# Review — #40 t

## Attempt 1 — 2026-11-02 10:00

### Spec

the first finding
VERDICT: BLOCK

### Standards

nothing

## Attempt 2 — 2026-11-02 11:00

### Spec

${spec}

### Standards

VERDICT: BLOCK is not this section's to say
`,
    );
  };
  const done = () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["bash", "-c", 'printf "%s" "$1" > ../prompt', "agent"],
      launch: true,
    });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    c = fx;
    return fx;
  };
  const marker = (fx: Consumer, name: string) => join(fx.wt(40), name);
  const FINDING = ".slice-reviews/last-block.md";

  it("with no dispatcher: marks the slice, and the next run opens the session with the finding", async () => {
    const fx = done();
    reviewed(fx, "the second finding\nVERDICT: BLOCK");

    const r = azelfRelaunch(fx, "40");

    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `#40 goes back to a session, with the review's finding in ${fx.wt(
        40,
      )}/${FINDING}.`,
    );
    expect(r.out).toContain(
      "no running dispatcher has #40 — azelf run --auto 40 starts one",
    );
    expect(existsSync(marker(fx, ".slice-ready-to-land"))).toBe(false);
    expect(readFileSync(marker(fx, ".slice-interrupted"), "utf8")).toBe(
      "relaunch\n",
    );
    const finding = readFileSync(marker(fx, FINDING), "utf8");
    expect(finding).toContain("the second finding");
    expect(finding).not.toContain("the first finding");
    // In the exclude block: a dirty tree would read as unfinished work.
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");

    const run = runDispatcher(fx, [
      "--auto",
      "--once",
      "-y",
      "--no-review",
      "40",
    ]);
    expect(run.out).toContain("started #40");
    expect(run.out).not.toContain("marked done");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("init");
    const prompt = join(fx.root, "prompt");
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!existsSync(prompt) && Date.now() < end) {
      await new Promise((res) => setTimeout(res, 100));
    }
    expect(readFileSync(prompt, "utf8")).toContain(
      "Its finding is in .slice-reviews/last-block.md",
    );
  });

  it.each([true, false])(
    "keeps the report for the land, with .slice-reviews/ ignored: %s",
    (ignored) => {
      const fx = makeConsumer({
        worktrees: [40],
        remote: true,
        agent: [
          "bash",
          "-c",
          'printf "%s" "$1" > ../prompt\ngit commit -q --allow-empty -m "fix: more"\n./scripts/slice-done.sh',
          "agent",
        ],
        launch: true,
        startingGraceMs: 1_000,
      });
      c = fx;
      if (!ignored) {
        const exclude = join(fx.main, ".git", "info", "exclude");
        writeFileSync(
          exclude,
          readFileSync(exclude, "utf8").replace(".slice-reviews/\n", ""),
        );
      }
      commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
      sh(fx.wt(40), "./scripts/slice-done.sh -m 'Rotate the key.'");

      expect(azelfRelaunch(fx, "40").code).toBe(0);
      const r = runDispatcher(fx, [
        "--auto",
        "-y",
        "--no-review",
        "--interval",
        "1",
        "40",
      ]);

      expect(r.code, r.out).toBe(0);
      expect(readFileSync(fx.closeFile, "utf8")).toMatch(
        /\n\n## Report\n\n### From the session that finished at `[0-9a-f]{7}`, before the slice went back\n\nRotate the key\.\n$/,
      );
      expect(readFileSync(join(fx.root, "prompt"), "utf8")).toMatch(
        ignored
          ? /reported is in \.slice-reviews\/earlier-reports\.md: read it/
          : /reported is in \/\S+\/azelf-reports\.md: read it/,
      );
    },
  );

  it("keeps what slice-finished.sh said when a person starts the next session", () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: [
        "bash",
        "-c",
        "cp .slice-reviews/earlier-reports.md ../reports-seen; ./scripts/slice-finished.sh -m 'The second.'",
        "agent",
      ],
    });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-finished.sh -m 'The first.'");

    const s = shResult(fx.main, "./scripts/slice-session.sh 40");
    expect(existsSync(join(fx.root, "reports-seen")), s.out).toBe(true);
    sh(fx.wt(40), "./scripts/slice-done.sh");
    sh(fx.main, "./scripts/slice-land.sh 40");

    expect(readFileSync(fx.closeFile, "utf8")).toMatch(
      /\n\n## Report\n\n### .*, before the slice went back\n\nThe first\.\n\n### .*\n\nThe second\.\n$/,
    );
  });

  it("no BLOCK, no file: a PASS on the last attempt takes back an older finding", () => {
    const fx = done();
    mkdirSync(join(fx.wt(40), ".slice-reviews"));
    writeFileSync(marker(fx, FINDING), "from an earlier relaunch\n");
    reviewed(fx, "fine\nVERDICT: PASS");

    const r = azelfRelaunch(fx, "40");

    expect(r.code).toBe(0);
    expect(r.out).toContain("its last review gave no BLOCK to pass on");
    expect(existsSync(marker(fx, FINDING))).toBe(false);
  });

  it.each([
    ["what the red gates said", "gates-40.md"],
    ["the review's finding", "ticket-40.md"],
  ])(
    "where git does not ignore .slice-reviews/: says that %s stays behind, and where it is",
    (what, file) => {
      const fx = done();
      reviewed(fx, "the second finding\nVERDICT: BLOCK");
      const source = join(fx.main, ".slice-reviews", file);
      if (file.startsWith("gates"))
        writeFileSync(source, "# Red gates — #40\n");
      const exclude = join(fx.main, ".git", "info", "exclude");
      writeFileSync(
        exclude,
        readFileSync(exclude, "utf8").replace(".slice-reviews/\n", ""),
      );

      const r = azelfRelaunch(fx, "40");

      expect(r.code).toBe(0);
      expect(r.out).toContain(
        `#40 goes back to a session, but without ${what}: git does not ignore .slice-reviews/ in its worktree (run azelf init in the main checkout). It is in ${source}.`,
      );
      expect(r.out).not.toContain("gave no BLOCK");
      expect(existsSync(marker(fx, FINDING))).toBe(false);
    },
  );

  it("a review that could not run is no finding", () => {
    const fx = done();
    reviewed(fx, "(spec review did not return — treating as BLOCK)");

    const r = azelfRelaunch(fx, "40");

    expect(r.code).toBe(0);
    expect(existsSync(marker(fx, FINDING))).toBe(false);
  });

  it("refuses a ticket with no worktree, and an unusable id", () => {
    c = makeConsumer({});
    const none = azelfRelaunch(c, "99");
    expect(none.code).toBe(1);
    expect(none.out).toContain("#99: no worktree at");
    expect(azelfRelaunch(c, "nope").code).toBe(64);
    expect(azelfRelaunch(c, "99", "100").code).not.toBe(0);
  });

  /** A refusal changes nothing: the ready marker is still there. */
  const refused = (fx: Consumer, text: string) => {
    const r = azelfRelaunch(fx, "40");
    expect(r.code).toBe(1);
    expect(r.out).toContain(text);
    expect(existsSync(marker(fx, ".slice-ready-to-land"))).toBe(true);
    expect(existsSync(marker(fx, ".slice-interrupted"))).toBe(false);
  };

  it("refuses a held worktree", () => {
    const fx = done();
    sh(fx.main, "./scripts/azelf hold 40 --why 'by hand'");
    refused(fx, "#40: it is held");
  });

  it("refuses with a git operation in progress", () => {
    const fx = done();
    const dir = git(fx.wt(40), "rev-parse", "--git-path", "rebase-merge");
    mkdirSync(isAbsolute(dir) ? dir : join(fx.wt(40), dir), {
      recursive: true,
    });
    refused(fx, "is in progress in its worktree");
  });

  it("refuses a live session", () => {
    const fx = done();
    const session = fakeSession(fx, 40);
    sessions.push(session);
    refused(fx, `a session is running in it (pid ${session.pid})`);
  });

  it("refuses a slice whose land only has to finish", () => {
    const fx = done();
    writeFileSync(join(fx.main, ".git", "azelf-landed-40.txt"), "x\n");
    refused(fx, "it is pushed already");
  });
});

/**
 * Phase 3 of the stale-base plan: among the slices ready in one round, one
 * retried only because the base moved goes after the rest.
 */
describe("the land order after a park", () => {
  it("lands a branch that moved before a slice retried only because the base moved", async () => {
    // Both park on the same red gate. Then, in one round, #41 gets the fix
    // on its branch and the base moves for an unrelated reason: #40 is due
    // because the base moved, #41 because its branch did. Ticket order would
    // try #40 first, fail the same gate again and spend an automatic retry;
    // #41 goes first, and #40 passes once it is rebased onto #41's fix. #42
    // keeps running so the run does not stop with everything parked.
    c = makeConsumer({
      worktrees: [40, 41, 42],
      remote: true,
      gate: ["test", "-f", "fixed.txt"],
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    commitIn(c.wt(41), "b.txt", "b\n", "feat: b");
    sh(c.wt(41), "./scripts/slice-done.sh");
    sessions.push(fakeSession(c, 42));
    d = startDispatcher(c, ["-y", "--interval", "1", "40", "41", "42"]);
    await d.until("✗ #40 did not land — the gates are red");
    await d.until("✗ #41 did not land — the gates are red");

    commitIn(c.wt(41), "fixed.txt", "fixed\n", "fix: fixed.txt");
    commitIn(c.main, "unrelated.txt", "x\n", "chore: unrelated");

    await d.until("#41 first — #40 is retried only because main moved");
    await d.until("✓ closed #41");
    await d.until("✓ closed #40");

    const out = d.output();
    expect(out).toContain(
      "main moved since #40 was parked — retrying (automatic retry 1 of 2).",
    );
    expect(out).toContain(
      "#41 has moved since it was parked — retrying the land.",
    );
    expect(out.indexOf("landing #41 …")).toBeLessThan(
      out.indexOf("landing #40 …"),
    );
    // #40 was not tried first and parked again: one red park, no second retry.
    expect(out.split("✗ #40 did not land — the gates are red").length - 1).toBe(
      1,
    );
    expect(out).not.toContain("automatic retry 2 of 2");
    expect(git(c.main, "log", "--format=%s", "main")).toBe(
      "feat: a\nfix: fixed.txt\nfeat: b\nchore: unrelated\ninit",
    );
  });
});
