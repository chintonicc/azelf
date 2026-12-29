import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  azelfCli,
  commitIn,
  endConsumer,
  fakeSession,
  makeConsumer,
  runDispatcher,
  sh,
  shResult,
  startAzelf,
  startDispatcher,
} from "./fixture";
import { endAfterEach, sessions } from "./runFixture";

/**
 * `startCheck`: a project's own say in whether a ticket may start.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

const args = (...more: string[]) => ["-y", "--interval", "1", ...more];
const times = (text: string) => (d?.output() ?? "").split(text).length - 1;

/**
 * A check a test steers: `no-<ticket>` beside the main checkout is a script that
 * answers for that ticket, and without one it may start. Who was asked about is
 * in `asked`, and the text each got in `text-<ticket>`.
 */
const CHECK = `echo "$SLICE_TICKET" >> ../asked
cat > "../text-$SLICE_TICKET"
if [ -e "../no-$SLICE_TICKET" ]; then . "../no-$SLICE_TICKET"; fi
`;
const checkedBy = (command: string[]) =>
  `startCheck: ${JSON.stringify(command)},`;
const CONFIG = checkedBy(["bash", "-c", CHECK]);

const refuse = (fx: Consumer, id: string, script: string) =>
  writeFileSync(join(fx.root, `no-${id}`), `${script}\n`);
const allow = (fx: Consumer, id: string) => rmSync(join(fx.root, `no-${id}`));
const askedAbout = (fx: Consumer) =>
  existsSync(join(fx.root, "asked"))
    ? readFileSync(join(fx.root, "asked"), "utf8").trim().split("\n")
    : [];

const NEEDS = "echo 'legal/terms.md needs a line in approvals.txt'; exit 1";
const WAITS = "#41 waits — startCheck: legal/terms.md needs a line";

/** Nothing has a worktree yet. */
const fresh = (configExtra = CONFIG, ids = ["41"]) => {
  const fx = makeConsumer({ remote: true, agent: ["true"], configExtra });
  for (const id of ids) fx.setTicket(id, {});
  return fx;
};

/** #40 is running, and #41 and #42 are ready. */
const wave = (configExtra = CONFIG) => {
  const fx = makeConsumer({
    worktrees: [40],
    remote: true,
    agent: ["true"],
    launch: true,
    startingGraceMs: 500,
    configExtra,
  });
  commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
  sessions.push(fakeSession(fx, 40));
  for (const id of ["40", "41", "42"]) fx.setTicket(id, {});
  return fx;
};

describe("what startCheck answers", () => {
  it("0: the ticket starts, and the banner names the command", () => {
    c = fresh(checkedBy(["true"]));
    const r = runDispatcher(c, args("--once", "41"));

    expect(r.out).toContain(
      "startCheck: true — asked before a ticket gets its worktree",
    );
    expect(r.out).toContain("✓ prepped");
    expect(r.out).not.toContain("#41 waits");
    // The dispatcher has asked: the prep does not ask again.
    expect(r.out).not.toContain("startCheck lets #41 start");
    expect(existsSync(c.wt(41))).toBe(true);
  });

  it("1: it waits, with the first line as the reason and all of it once below", () => {
    c = fresh();
    refuse(
      c,
      "41",
      "echo 'two lines are missing:'; echo '  - a.md' >&2;exit 1",
    );
    const r = runDispatcher(c, args("41"));

    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "[round 1] #41 waits — startCheck: two lines are missing:\n    two lines are missing:\n      - a.md\n",
    );
    expect(r.out.split("- a.md").length - 1).toBe(1);
    expect(r.out).toContain(
      "[round 1] 0 running · 0 blocked · 1 waiting on startCheck · 0 open",
    );
    expect(r.out).not.toContain("prepping");
    expect(existsSync(c.wt(41))).toBe(false);
  });

  it("1 without a word: it waits, and the line says that no reason was given", () => {
    c = fresh(checkedBy(["false"]));
    expect(runDispatcher(c, args("41")).out).toContain(
      "#41 waits — startCheck: no reason given\n",
    );
  });

  it("another exit code, or a signal: the check itself failed, and what it printed is shown", async () => {
    for (const [script, how] of [
      ["echo 'approvals.txt: no such file'; exit 2", "it exited 2"],
      [
        "echo 'approvals.txt: no such file'; kill -KILL $$",
        "it ended on SIGKILL",
      ],
    ] as const) {
      c = fresh();
      refuse(c, "41", script);
      const r = runDispatcher(c, args("41"));

      expect(r.code).toBe(1);
      expect(r.out).toContain(
        `#41 waits — startCheck itself failed: ${how}\n    approvals.txt: no such file\n`,
      );
      expect(r.out).not.toContain("prepping");
      await endConsumer(c);
    }
  });

  it("a command that does not exist: the ticket waits", () => {
    c = fresh(checkedBy(["./scripts/not-there.sh"]));
    const r = runDispatcher(c, args("41"));

    expect(r.code).toBe(1);
    expect(r.out).toMatch(
      /#41 waits — startCheck itself failed: it could not be started — .*ENOENT/,
    );
    expect(r.out).not.toContain("prepping");
  });

  it("none: it is stopped with what it started, and holds up no other ticket", () => {
    c = fresh(CONFIG, ["41", "42"]);
    // The child would write the file if it lived on.
    refuse(c, "41", "echo looking; (sleep 6; touch ../lived-on) & wait");
    const r = runDispatcher(c, args("--once", "--max", "1", "41", "42"), {
      env: { SLICE_START_CHECK_SECONDS: "2" },
    });

    expect(r.out).toContain(
      "#41 waits — startCheck itself failed: no answer within 2 s, so it was stopped\n    looking\n",
    );
    expect(r.out).toContain("prepping #42");
    expect(existsSync(c.wt(41))).toBe(false);
    sh(c.root, "sleep 6");
    expect(existsSync(join(c.root, "lived-on"))).toBe(false);
  });

  it("the config refuses one that is not a list of words", async () => {
    for (const value of ['"./may-start.sh"', '["./may-start.sh", ""]']) {
      c = makeConsumer({ configExtra: `startCheck: ${value},` });
      const r = runDispatcher(c, ["--plan"]);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        "startCheck must be an array of non-empty strings",
      );
      await endConsumer(c);
    }
  });
});

describe("what startCheck is given", () => {
  it("the text the session gets as .slice-ticket.md, unchanged, in the main checkout", () => {
    c = fresh(
      checkedBy([
        "bash",
        "-c",
        `pwd -P > ../cwd; echo "$#" >> ../cwd\n${CHECK}`,
      ]),
    );
    c.setTicket("41", {
      title: 'it\'s a "title" with $(touch ../run-by-a-shell)',
      body: "Quotes ' \" and `touch ../run-by-a-shell`, $(touch ../run-by-a-shell)\n\n\\n $HOME %s — ü\n\n--flag\n\n",
    });
    const r = runDispatcher(c, args("--once", "41"));

    expect(r.out).toContain("✓ prepped");
    const text = readFileSync(join(c.root, "text-41"), "utf8");
    expect(text).toBe(readFileSync(join(c.wt(41), ".slice-ticket.md"), "utf8"));
    expect(text).toContain("$(touch ../run-by-a-shell)\n\n\\n $HOME %s — ü\n");
    expect(existsSync(join(c.root, "run-by-a-shell"))).toBe(false);
    expect(readFileSync(join(c.root, "cwd"), "utf8")).toBe(`${c.main}\n0\n`);
  });

  it("the same text when a person starts the session, up to a last line without a newline", () => {
    // `read` drops a last line that no newline ends.
    const byLine = `while read -r line; do
  if [ "$line" = "- legal/terms.md" ]; then echo "$line is not approved"; exit 1; fi
done < "../text-$SLICE_TICKET"`;
    c = fresh();
    c.setTicket("41", { body: "Touches:\n\n- legal/terms.md" });
    refuse(c, "41", byLine);
    const textOf41 = join(c.root, "text-41");

    expect(runDispatcher(c, args("41")).out).toContain(
      "#41 waits — startCheck: - legal/terms.md is not approved\n",
    );
    const inARun = readFileSync(textOf41, "utf8");
    rmSync(textOf41);

    expect(
      sh(c.main, "./scripts/slice-session.sh 41 --prep-only 2>&1"),
    ).toContain(
      "a run would let #41 wait — startCheck: - legal/terms.md is not approved\n",
    );
    expect(readFileSync(textOf41, "utf8")).toBe(inARun);
    expect(readFileSync(join(c.wt(41), ".slice-ticket.md"), "utf8")).toBe(
      inARun,
    );
  });

  it("a command named by a relative path is the main checkout's, in a run and by hand", () => {
    c = fresh(checkedBy(["./may-start.sh"]));
    writeFileSync(
      join(c.main, "may-start.sh"),
      "#!/usr/bin/env bash\necho 'said by may-start.sh'\nexit 1\n",
      { mode: 0o755 },
    );

    expect(runDispatcher(c, args("41")).out).toContain(
      "#41 waits — startCheck: said by may-start.sh\n",
    );
    expect(
      sh(c.main, "./scripts/slice-session.sh 41 --prep-only 2>&1"),
    ).toContain(
      "a run would let #41 wait — startCheck: said by may-start.sh\n",
    );
  });

  it("a long text it does not read does no harm", () => {
    c = fresh(checkedBy(["true"]));
    c.setTicket("41", { body: "long ".repeat(200_000) });
    expect(runDispatcher(c, args("--once", "41")).out).toContain("✓ prepped");
  });
});

describe("a ticket startCheck refuses, in a run", () => {
  it("does not keep the next one from starting with --max 1", () => {
    c = fresh(CONFIG, ["41", "42", "43"]);
    refuse(c, "41", NEEDS);
    const r = runDispatcher(c, args("--once", "--max", "1", "41", "42", "43"));

    expect(r.out).toContain(WAITS);
    expect(r.out).toContain("[round 1] starting #42\n");
    expect(existsSync(c.wt(42))).toBe(true);
    // No slot is left for #43, so nobody asked about it.
    expect(askedAbout(c)).toEqual(["41", "42"]);
  });

  it("starts in the same run once the check says yes; each change is said once", async () => {
    c = wave();
    refuse(c, "41", NEEDS);
    d = startDispatcher(c, args("--max", "2", "40", "41"));
    await d.until(WAITS);
    await d.until(
      "1 running · 0 blocked · 1 waiting on startCheck · 1 open — land one",
    );
    await d.until("[round 3]");
    expect(times("#41 waits")).toBe(1);

    refuse(c, "41", "echo 'now something else'; exit 1");
    await d.until("#41 waits — startCheck: now something else\n");
    allow(c, "41");
    await d.until("#41 is in the run again — startCheck lets it start\n");
    await d.until("prepping #41");
    await d.until("✓ prepped");
    expect(times("#41 waits")).toBe(2);
    expect(times("#41 is in the run again")).toBe(1);
    // Neither is one with a worktree asked about.
    expect(askedAbout(c)).not.toContain("40");
  });

  it("ends a run with only such tickets left, with the reasons and the command", async () => {
    c = wave();
    c.setTicket("42", { blockedBy: ["41"] });
    refuse(c, "41", NEEDS);
    d = startDispatcher(c, args("40", "41", "42"));
    await d.until(
      "1 running · 1 blocked · 1 waiting on startCheck · 2 open — land one",
    );
    sh(c.wt(40), "./scripts/slice-done.sh");

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(out).toContain("landing #40");
    expect(out).toContain(
      "nothing can advance — every ticket left waits on startCheck, or is blocked by one that does.",
    );
    expect(out).toMatch(
      /── waiting on startCheck \(1\) ─+\n {2}#41 {2}startCheck: legal\/terms\.md needs a line in approvals\.txt — blocks #42\n\n {2}To pick the run up again:\n\n {4}\.\/scripts\/azelf run -y --interval 1 41 42\n/,
    );
    expect(out).not.toContain("prepping");
    expect(askedAbout(c)).not.toContain("42");
  });

  it("is not asked about while its label is off, and `azelf first` names the reason", async () => {
    c = wave();
    refuse(c, "41", NEEDS);
    c.setTicket("42", { blockedBy: ["41"] });
    d = startDispatcher(c, args("40", "41", "42"));
    await d.until(WAITS);
    azelfCli(c, "first", "41");
    await d.until(
      "] #41 goes first, but it waits — startCheck: legal/terms.md needs a line in approvals.txt\n",
    );
    azelfCli(c, "first", "42");
    await d.until(
      "] #42 goes first, after #41, which blocks it\n  #41 waits — startCheck: legal/terms.md",
    );

    c.setTicket("41", { ready: false });
    await d.until("#41 is paused");
    await d.until("1 running · 1 blocked · 1 paused · 2 open");
    const before = askedAbout(c).length;
    const rounds = times("[round ");
    while (times("[round ") < rounds + 3) {
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(askedAbout(c)).toHaveLength(before);
  });

  it("does not end over a text that could not be read, and asks once it can", () => {
    // The dispatcher's first read is the plan's; the next two are for the check.
    c = fresh(`${CONFIG}
  tracker: (() => {
    let reads = 0;
    return {
      ...tracker,
      body: (id) => {
        reads += process.argv[1]?.endsWith("slice-run.ts") ? 1 : 0;
        if (reads === 2 || reads === 3) throw new Error("gh issue view failed:\\nHTTP 502");
        return tracker.body(id);
      },
    };
  })(),`);
    refuse(c, "41", NEEDS);
    const r = runDispatcher(c, args("41"));

    expect(r.code).toBe(1);
    expect(
      r.out.split("couldn't read #41 from Fake to ask startCheck about it"),
    ).toHaveLength(2);
    expect(r.out).toContain("asked again next round: HTTP 502");
    expect(r.out).toContain("[round 1] 0 running · 1 queued · 0 blocked");
    expect(r.out).toContain(`[round 3] ${WAITS}`);
    expect(askedAbout(c)).toEqual(["41"]);
  });
});

describe("a run stopped while startCheck is asked", () => {
  it("ends the check, starts nothing and does not blame the check", async () => {
    c = fresh();
    refuse(c, "41", "echo $$ > ../check-pid; while :; do sleep 0.2; done");
    d = startAzelf(c, ["run", ...args("41")], { group: true });
    const pidFile = join(c.root, "check-pid");
    while (!existsSync(pidFile)) await new Promise((r) => setTimeout(r, 50));
    process.kill(-d.pid, "SIGINT");

    expect(await d.exited).toBe(130);
    expect(d.output()).not.toContain("itself failed");
    expect(d.output()).not.toContain("prepping");
    expect(d.output()).toContain("azelf run -y --interval 1 41\n");
    const pid = readFileSync(pidFile, "utf8").trim();
    expect(shResult(c.root, `ps -p ${pid}`).ok).toBe(false);
  });
});

describe("startCheck outside the rounds", () => {
  it("--plan lists the ones that would wait, blocked ones too, and starts nothing", () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      configExtra: `${CONFIG} humanLabel: "human",`,
    });
    for (const id of ["40", "41"]) c.setTicket(id, {});
    c.setTicket("42", { blockedBy: ["41"] });
    c.setTicket("43", { labels: ["human"] });
    for (const id of ["40", "43"]) refuse(c, id, "exit 1");
    refuse(c, "42", "echo 'a.md is not approved'; echo 'nor is b.md'; exit 1");
    const r = runDispatcher(c, ["--plan"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "\n  startCheck: 1 of 2 would wait:\n    #42  startCheck: a.md is not approved\n        a.md is not approved\n        nor is b.md\n",
    );
    expect(askedAbout(c).sort()).toEqual(["41", "42"]);
    expect(existsSync(c.wt(41))).toBe(false);

    allow(c, "42");
    expect(runDispatcher(c, ["--plan"]).out).toContain(
      "startCheck: asked about 2, none would wait\n",
    );
  });

  it("without one, nothing is asked and nothing is printed", () => {
    c = fresh("");
    expect(runDispatcher(c, ["--plan"]).out).not.toContain("startCheck");
    expect(runDispatcher(c, args("--once", "41")).out).not.toContain(
      "startCheck",
    );
    expect(
      sh(c.main, "./scripts/slice-session.sh 41 --prep-only 2>&1"),
    ).not.toContain("startCheck");
  });

  it("a session started by hand prints the reason and goes on, and asks only before the worktree", () => {
    c = fresh();
    refuse(c, "41", NEEDS);
    const first = shResult(
      c.main,
      "./scripts/slice-session.sh 41 --prep-only 2>&1",
    );
    expect(first.ok, first.out).toBe(true);
    expect(first.out).toContain(
      "⚠ a run would let #41 wait — startCheck: legal/terms.md needs a line in approvals.txt\n  Going on: you started it by hand.\n",
    );
    expect(first.out).toContain("✓ prepped");

    const again = shResult(
      c.main,
      "./scripts/slice-session.sh 41 --prep-only 2>&1",
    );
    expect(again.ok, again.out).toBe(true);
    expect(again.out).not.toContain("startCheck");
    expect(askedAbout(c)).toEqual(["41"]);
  });
});
