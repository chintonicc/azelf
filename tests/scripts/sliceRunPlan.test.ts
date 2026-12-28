import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  commitIn,
  fakeSession,
  makeConsumer,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import { endAfterEach, holdClaim, sessions } from "./runFixture";

/**
 * Which tickets a run takes, and which it leaves or waits for.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * A parent is a heading over work, not work. Its children leave the ready set
 * as they land, so they are counted wherever they are; naming the parent still
 * runs it, and the plan says that it did.
 */
describe("a parent is not a slice", () => {
  const PARENT = "## Parent\n\n#45 — the spec\n";

  const spec = (childState: "open" | "closed"): Consumer => {
    const fx = makeConsumer({});
    fx.setTicket("45", { title: "Spec: the feature" });
    fx.setTicket("47", { body: PARENT, state: "closed" });
    fx.setTicket("48", { body: PARENT, state: childState });
    return fx;
  };

  it("a bare plan leaves out a parent whose children are all closed, and says what to do", () => {
    c = spec("closed");
    const r = runDispatcher(c, ["--plan"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "⚠ #45 excluded — its 2 children are all closed. Close it, or remove ready.",
    );
    expect(r.out).toContain("Run it anyway with: azelf run 45");
    expect(r.out).not.toContain("wave 1");
  });

  it("a bare plan counts the closed children of a parent that still has an open one", () => {
    c = spec("open");
    const r = runDispatcher(c, ["--plan"]);

    expect(r.out).toContain(
      "⚠ #45 excluded — named as Parent by #47 #48 (1 open)",
    );
    expect(r.out).toContain("#48  t");
    expect(r.out).not.toContain("#45  Spec");
  });

  it("a parent the tracker knows natively is left out too, with its children outside the set", () => {
    c = makeConsumer({});
    c.setTicket("45", { children: ["47", "48"] });
    c.setTicket("47", { state: "closed" });
    c.setTicket("48", { state: "closed" });
    const r = runDispatcher(c, ["--plan"]);

    expect(r.out).toContain("⚠ #45 excluded — its 2 children are all closed.");
  });

  it("a named parent is planned, and the plan says it is one", () => {
    c = spec("closed");
    const r = runDispatcher(c, ["--plan", "45"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain("#45  Spec: the feature");
    expect(r.out).toContain(
      "⚠ #45 is a parent (#47 #48, all closed) — running it as a slice because you named it",
    );
    expect(r.out).not.toContain("excluded");
  });

  it("a named ticket without the ready label is planned, and the plan says so", () => {
    c = makeConsumer({});
    c.setTicket("2", { ready: false });
    c.setTicket("4", { ready: false });
    const r = runDispatcher(c, ["--plan", "2", "3", "4"]);

    expect(r.out).toContain(
      "⚠ not labelled ready: #2 #4 — running them because you named them",
    );
    expect(runDispatcher(c, ["--plan", "3"]).out).not.toContain("not labelled");
  });
});

/**
 * A `humanLabel` ticket is a gate, not a slice: never dispatched, even when
 * named, and its dependents wait for it. A run with nothing else to do stops
 * and says which tickets to close.
 */
describe("a ticket for a person (humanLabel)", () => {
  const HUMAN = 'humanLabel: "human",';

  it("is held in the plan, and the plan says what waits on it", () => {
    c = makeConsumer({ configExtra: HUMAN });
    c.setTicket("2", { ready: false, labels: ["human"] });
    c.setTicket("3", { blockedBy: ["2"] });
    const r = runDispatcher(c, ["--plan", "2", "3"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain("wave 1  1 ticket, 1 waiting on a human");
    expect(r.out).toContain("#2  t  [waiting on a human]");
    expect(r.out).toContain(
      "⚠ #2 is labelled human — not starting it; #3 waits until it is closed",
    );
    expect(r.out).not.toContain("not labelled ready");
    expect(r.out).toContain("widest wave: 1");
  });

  it("is never prepped, and a run with only it left stops with the resume line", () => {
    c = makeConsumer({ remote: true, agent: ["true"], configExtra: HUMAN });
    c.setTicket("2", { labels: ["human"] });
    c.setTicket("3", { blockedBy: ["2"] });
    const r = runDispatcher(c, ["-y", "--interval", "1", "2", "3"]);

    expect(r.code).toBe(1);
    expect(r.out).not.toContain("prepping #2");
    expect(r.out).toContain(
      "[round 1] 0 running · 0 blocked · 2 waiting on a human · 2 open — land one to advance",
    );
    expect(r.out).toContain(
      "nothing can advance — what is left waits on a human:\n    #2  human — blocks #3\n  Close it when done, then pick the run up again:\n\n    ./scripts/azelf run -y --interval 1 2 3\n",
    );
  });

  it("stops the same way when the person's ticket is outside the set", () => {
    c = makeConsumer({ remote: true, agent: ["true"], configExtra: HUMAN });
    c.setTicket("2", { ready: false, labels: ["human"] });
    c.setTicket("3", { blockedBy: ["2"] });
    const r = runDispatcher(c, ["-y", "--interval", "1"]);

    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "#3  t  ← blocked by #2 (outside this set, waiting on a human)",
    );
    expect(r.out).toContain(
      "    #2  human, outside this set — blocks #3\n  Close it when done, then pick the run up again:\n\n    ./scripts/azelf run -y --interval 1 3\n",
    );
  });

  it("starts a ticket the round after its outside blocker is closed", async () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    c.setTicket("3", { blockedBy: ["5"] });
    c.setTicket("5", { ready: false });
    d = startDispatcher(c, ["-y", "--interval", "1", "3"]);
    await d.until("[round 2]");
    expect(d.output()).not.toContain("prepping #3");

    c.setTicket("5", { state: "closed" });
    await d.until("prepping #3");
    await d.until("✓ prepped");
  });

  it("stops the same way when the person's ticket is in another repo", () => {
    c = makeConsumer({ remote: true, agent: ["true"], configExtra: HUMAN });
    c.setTicket("acme/web#2", { ready: false, labels: ["human"] });
    c.setTicket("3", { blockedBy: ["acme/web#2"] });
    const r = runDispatcher(c, ["-y", "--interval", "1", "3"]);

    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "    acme/web#2  human, in another repo — blocks #3\n",
    );
  });

  it("refuses a humanLabel that is the readyLabel", () => {
    c = makeConsumer({ configExtra: 'humanLabel: "ready",' });
    c.setTicket("2", {});
    expect(runDispatcher(c, ["--plan"]).out).toContain(
      "humanLabel is the same as readyLabel",
    );
  });
});

/**
 * A blocker in another repo comes back from the tracker as `acme/web#7`, an id
 * outside `idPattern`. It is never run here, only waited for, and a ticket in
 * the set with the same number is another ticket.
 */
describe("a blocker in another repo", () => {
  it("is shown under its own id, as in another repo, and holds only its ticket", () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    c.setTicket("3", { blockedBy: ["acme/web#7"] });
    c.setTicket("7", {});
    c.setTicket("acme/web#7", { ready: false });
    const r = runDispatcher(c, ["--plan", "3", "7"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain("wave 1  2 tickets");
    expect(r.out).toContain(
      "#3  t  ← blocked by acme/web#7 (in another repo)\n",
    );
    expect(r.out).not.toContain("← blocked by #7");
  });

  it("is waited for, and the ticket starts the round after it closes", async () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    c.setTicket("3", { blockedBy: ["acme/web#7"] });
    // This repo's #7 is closed. It is not the blocker, and releases nothing.
    c.setTicket("7", { ready: false, state: "closed" });
    c.setTicket("acme/web#7", { ready: false });
    d = startDispatcher(c, ["-y", "--interval", "1", "3"]);
    await d.until(
      "[round 1] 0 running · 1 blocked · 1 open — waiting on another repo: acme/web#7\n",
    );
    expect(d.output()).not.toContain("prepping #3");

    c.setTicket("acme/web#7", { ready: false, state: "closed" });
    await d.until("prepping #3");
    await d.until("✓ prepped");
  });
});

describe("a named ticket without the ready label", () => {
  it("is prepped, not refused for the label", () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    c.setTicket("2", { ready: false });
    const r = runDispatcher(c, ["--once", "-y", "2"]);

    expect(r.out).toContain("prepping #2");
    expect(r.out).toContain("✓ prepped");
    expect(r.out).not.toContain("missing the 'ready' label");
  });
});

/**
 * A body that names a blocker the tracker has no edge for. The plan is still
 * built from edges, but a dispatch does not start over the claim: someone
 * records the edge or says to run anyway.
 */
describe("a blocker only the body names stops the dispatch", () => {
  const claimed = (): Consumer => {
    const fx = makeConsumer({ remote: true, agent: ["true"] });
    fx.setTicket("81", {});
    fx.setTicket("82", { body: "## Blocked by\n\n#81\n" });
    return fx;
  };
  const LINE =
    "✗ #82's body says it is blocked by #81 (in this run, wave 1). Fake has no edge.";

  it("--plan prints where the blocker is and the two ways out, and exits 0", () => {
    c = claimed();
    const r = runDispatcher(c, ["--plan"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain(LINE);
    expect(r.out).toContain("record the edges:  azelf run --sync-edges -y");
    expect(r.out).toContain(
      "or run as planned: azelf run --ignore-body-blockers",
    );
  });

  it("a dispatch exits 1 before anything is prepped, -y included", () => {
    c = claimed();
    const r = runDispatcher(c, ["-y", "--once", "81", "82"]);

    expect(r.code).toBe(1);
    expect(r.out).toContain(LINE);
    expect(r.out).toContain("not dispatching");
    expect(r.out).toContain("azelf run --sync-edges -y 81 82");
    expect(r.out).toContain("azelf run --ignore-body-blockers -y --once 81 82");
    expect(existsSync(c.wt(81))).toBe(false);
    expect(existsSync(c.wt(82))).toBe(false);
  });

  it("quotes the list item it read, and not the prose under the list", () => {
    c = claimed();
    c.setTicket("83", {});
    c.setTicket("82", {
      body: "## Blocked by\n\n- #81 — the storage policy\n\n#83 landed its half already.\n",
    });
    const r = runDispatcher(c, ["--plan"]);

    expect(r.out).toContain(
      `${LINE}\n      read from: "- #81 — the storage policy"`,
    );
    expect(r.out).not.toContain("blocked by #83");
  });

  it("names a blocker outside the run as open, not in this run", () => {
    c = claimed();
    const r = runDispatcher(c, ["--plan", "82"]);

    expect(r.out).toContain(
      "✗ #82's body says it is blocked by #81 (open, not in this run). Fake has no edge.",
    );
  });

  it("--ignore-body-blockers runs as planned, and the line is a note", () => {
    c = claimed();
    const r = runDispatcher(c, [
      "--ignore-body-blockers",
      "-y",
      "--once",
      "--no-start",
    ]);

    expect(r.out).toContain(
      "ℹ #82's body says it is blocked by #81 (in this run, wave 1). Fake has no edge.",
    );
    expect(r.out).not.toContain("not dispatching");
    expect(existsSync(c.wt(81))).toBe(true);
    expect(existsSync(c.wt(82))).toBe(true);
  });

  it("a closed blocker is not a claim: the run proceeds and says nothing", () => {
    c = claimed();
    c.setTicket("81", { state: "closed" });
    const r = runDispatcher(c, ["-y", "--once", "--no-start", "82"]);

    expect(r.out).not.toContain("body says");
    expect(r.out).not.toContain("not dispatching");
    expect(existsSync(c.wt(82))).toBe(true);
  });

  it("--sync-edges -y writes the edge, and the next plan schedules on it", () => {
    c = claimed();
    const sync = runDispatcher(c, ["--sync-edges", "-y"]);
    expect(sync.code).toBe(0);
    expect(sync.out).toContain("✓ #82 blocked by #81");

    const r = runDispatcher(c, ["--plan"]);
    expect(r.out).not.toContain("body says");
    expect(r.out).toContain("wave 2");
  });

  it("--sync-edges writes a blocker in another repo under its own id", () => {
    c = claimed();
    c.setTicket("82", { body: "## Blocked by\n\nacme/web#7\n" });
    c.setTicket("acme/web#7", { ready: false });
    const sync = runDispatcher(c, ["--sync-edges", "-y"]);

    expect(sync.code).toBe(0);
    expect(sync.out).toContain("    #82 blocked by acme/web#7\n");
    expect(sync.out).toContain("  ✓ #82 blocked by acme/web#7\n");
    expect(sync.out).not.toContain("#acme/web#7");
    const tickets = JSON.parse(readFileSync(c.ticketsFile, "utf8"));
    expect(tickets["82"].blockedBy).toEqual(["acme/web#7"]);
  });

  it("--sync-edges without -y and without a terminal says how to confirm", () => {
    c = claimed();
    const r = runDispatcher(c, ["--sync-edges"]);

    expect(r.out).toContain(
      "stopped. Nothing was written. Confirm without a prompt with: azelf run --sync-edges -y",
    );
  });
});

/**
 * `--parent <id>`: a wave picked by the issue it hangs under, not by listing
 * its tickets. On consumer-b a wave's tickets were passed by hand, so a child
 * labelled later needed a new run, and a bare run would have taken older ready
 * tickets that were not part of the wave.
 */
describe("azelf run --parent", () => {
  const PARENT = "## Parent\n\n#206\n";
  const inTree = (out: string, id: string) =>
    new RegExp(`^ {6}#${id}  `, "m").test(out);

  it("plans the ready tickets under the parent: its ## Parent children and its own", () => {
    c = makeConsumer({ agent: ["true"] });
    c.setTicket("206", { title: "the wave", children: ["211"] });
    c.setTicket("210", { title: "prose child", body: PARENT });
    c.setTicket("211", { title: "native child" });
    c.setTicket("212", { body: "## Parent\n\n#300\n" });
    c.setTicket("213", {});

    const r = runDispatcher(c, ["--plan", "--parent", "206"]);

    expect(r.code).toBe(0);
    expect(inTree(r.out, "210")).toBe(true);
    expect(inTree(r.out, "211")).toBe(true);
    for (const id of ["206", "212", "213"]) {
      expect(inTree(r.out, id), id).toBe(false);
    }
  });

  it("refuses ids beside it, and a value that is not a ticket, with 64", () => {
    c = makeConsumer({ agent: ["true"] });
    const both = runDispatcher(c, ["--plan", "--parent", "206", "40"]);
    expect(both.code).toBe(64);
    expect(both.out).toContain(
      "--parent and ticket ids are two answers to which tickets — pass one.",
    );
    const bad = runDispatcher(c, ["--plan", "--parent", "x7"]);
    expect(bad.code).toBe(64);
    expect(bad.out).toContain('--parent takes a ticket id — "x7" is not one');
  });

  it("says how to put a ticket under a parent that has none ready", () => {
    c = makeConsumer({ agent: ["true"] });
    c.setTicket("206", {});
    c.setTicket("213", {});
    const r = runDispatcher(c, ["--plan", "--parent", "206"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "no ready tickets under #206 — label one ready, or give it a ## Parent section naming #206",
    );
  });

  it("takes a child labelled ready mid-run, raises the cap for it, and lands it", async () => {
    c = makeConsumer({ worktrees: [40, 41], remote: true, agent: ["true"] });
    c.setTicket("206", { title: "the wave" });
    c.setTicket("40", { body: PARENT });
    c.setTicket("41", { body: PARENT, ready: false });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    commitIn(c.wt(41), "b.txt", "b\n", "feat: b");
    sh(c.wt(41), "./scripts/slice-done.sh");
    sessions.push(fakeSession(c, 40));

    d = startDispatcher(c, ["-y", "--interval", "1", "--parent", "206"]);
    await d.until("[round 1]");
    expect(d.output()).toContain("concurrency cap: 1");
    c.setTicket("41", { ready: true });
    await d.until(
      "#41 joined — ready under #206 since the run started (wave 1)",
    );
    await d.until("concurrency cap: 1 → 2, the widest wave now");
    await d.until("landing #41");
    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until(
      "✓ every ticket under #206 closed — plan complete (a child labelled after this needs a new run).",
    );

    expect(await d.exited).toBe(0);
    expect(readFileSync(c.closeFile, "utf8")).toContain("41\nLanded on main");
  });

  it("names a child another run holds, and one that is a parent itself, once, and goes on", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    c.setTicket("206", { title: "the wave" });
    c.setTicket("40", { body: PARENT });
    c.setTicket("43", { body: PARENT, ready: false });
    c.setTicket("44", { body: PARENT, ready: false, children: ["45"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sessions.push(fakeSession(c, 40));
    holdClaim(c, "43", process.pid, "azelf run -y 43");

    d = startDispatcher(c, ["-y", "--interval", "1", "--parent", "206"]);
    await d.until("[round 1]");
    c.setTicket("43", { ready: true });
    c.setTicket("44", { ready: true });
    await d.until(
      `#43 is ready under #206, but #43 is already being dispatched by another run (pid ${process.pid}`,
    );
    await d.until(
      "#44 is ready under #206, but it is a parent itself (of #45) — left out of this run; its children are the work",
    );
    await d.until("[round 4]");
    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until("plan complete");

    expect(await d.exited).toBe(0);
    expect(d.output()).not.toContain("joined");
    expect(d.output().match(/#43 is ready under #206/g)).toHaveLength(1);
    expect(d.output().match(/#44 is ready under #206/g)).toHaveLength(1);
  });

  it("pauses a child that lost its label before it started, and resumes by the parent alone", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    c.setTicket("206", { title: "the wave" });
    c.setTicket("40", { body: PARENT });
    c.setTicket("42", { body: PARENT, blockedBy: ["40"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sessions.push(fakeSession(c, 40));

    d = startDispatcher(c, ["-y", "--interval", "1", "--parent", "206"]);
    await d.until("[round 1]");
    c.setTicket("42", { ready: false });
    await d.until("#42 is paused — no longer labelled ready");
    await d.until("1 running · 0 blocked · 1 paused · 1 open");

    expect(await d.stop()).toBe(143);
    expect(d.output()).toContain(
      "To pick the run up again:\n\n    ./scripts/azelf run -y --interval 1 --parent 206\n",
    );
    expect(d.output()).toContain(
      "with the label or without it:\n\n    ./scripts/azelf run -y --interval 1 40 42\n",
    );
  });
});

/**
 * Taking the ready label off is how a person keeps a ticket back while a run
 * is going. On consumer-b five such tickets failed to prep in every round,
 * each in a slot another ticket could have had.
 */
describe("a ticket that loses its ready label during the run", () => {
  const args = (...more: string[]) => ["-y", "--interval", "1", ...more];
  const PAUSED =
    "#41 is paused — no longer labelled ready, so it is not started until the label is back";
  const times = (text: string) => (d?.output() ?? "").split(text).length - 1;

  /** #40 is running; #41 and #42 are ready. */
  const wave = () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      launch: true,
      startingGraceMs: 500,
    });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sessions.push(fakeSession(fx, 40));
    for (const id of ["40", "41", "42"]) fx.setTicket(id, {});
    return fx;
  };

  it("takes no slot: the next ticket starts in the same round, and it is said once", async () => {
    c = wave();
    d = startDispatcher(c, args("--max", "1", "40", "41", "42"));
    await d.until("[round 1] 1 running · 2 queued · 0 blocked · 3 open");
    c.setTicket("41", { ready: false });
    await d.until(PAUSED);
    await d.until("1 running · 1 queued · 0 blocked · 1 paused · 2 open");

    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until("landing #40");
    await d.until("prepping #42");
    const landed = /\[round (\d+)\] 1 marked done/.exec(d.output())?.[1];
    expect(d.output()).toContain(`[round ${landed}] starting #42\n`);

    expect(d.output()).not.toContain("prepping #41");
    expect(d.output()).not.toContain("failed to prep");
    expect(d.output()).not.toContain("triage");
    expect(times(PAUSED)).toBe(1);
    expect(existsSync(c.wt(41))).toBe(false);
  });

  it("starts once the label is back, and says that once", async () => {
    c = wave();
    d = startDispatcher(c, args("--max", "1", "40", "41"));
    await d.until("[round 1] 1 running · 1 queued");
    c.setTicket("41", { ready: false });
    await d.until(PAUSED);
    c.setTicket("41", { ready: true });
    await d.until("#41 is in the run again — labelled ready");

    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until("prepping #41");
    expect(times("#41 is in the run again")).toBe(1);
    expect(times(PAUSED)).toBe(1);
  });

  it("ends a run with only paused tickets left, names them and what they block, and prints the command that starts them", async () => {
    c = wave();
    c.setTicket("42", { blockedBy: ["41"] });
    d = startDispatcher(c, args("--max", "1", "40", "41", "42"));
    await d.until("[round 1] 1 running · 1 queued · 1 blocked · 3 open");
    c.setTicket("41", { ready: false });
    await d.until("1 running · 1 blocked · 1 paused · 2 open");
    sh(c.wt(40), "./scripts/slice-done.sh");

    expect(await d.exited).toBe(1);
    const out = d.output();
    expect(out).toContain("landing #40");
    expect(out).toContain(
      "nothing can advance — every ticket left is paused, or waits on one that is.",
    );
    expect(out).toContain(
      "  #41  no longer labelled ready, not started — blocks #42\n\n  To start it with the rest of this run, with the label or without it:\n\n    ./scripts/azelf run -y --interval 1 --max 1 41 42\n",
    );
    expect(out).not.toContain("prepping");
    expect(out).not.toContain("plan complete");

    // The command does what it says: named, #41 runs without its label.
    const r = runDispatcher(c, ["-y", "--once", "41", "42"]);
    expect(r.out).toContain("prepping #41");
    expect(r.out).toContain("✓ prepped");
    expect(r.out).not.toContain("is paused");
  });

  it("is left out of the resume command of a run that was stopped", async () => {
    c = wave();
    d = startDispatcher(c, args("--max", "1", "40", "41"));
    await d.until("[round 1]");
    c.setTicket("41", { ready: false });
    await d.until(PAUSED);

    expect(await d.stop()).toBe(143);
    expect(d.output()).toContain(
      "To pick the run up again:\n\n    ./scripts/azelf run -y --interval 1 --max 1 40\n",
    );
    expect(d.output()).toContain("── paused (1)");
  });

  it("sees a label that came off while a land was going on", async () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      gate: ["bash", "-c", "until [ -e ../gate-go ]; do sleep 0.1; done"],
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    for (const id of ["40", "41"]) c.setTicket(id, {});
    sh(c.wt(40), "./scripts/slice-done.sh");
    c.setTicket("41", { blockedBy: ["40"] });
    d = startDispatcher(c, args("40", "41"));
    await d.until("1 marked done — landing one");
    c.setTicket("41", { ready: false });
    writeFileSync(join(c.root, "gate-go"), "");

    expect(await d.exited).toBe(1);
    expect(d.output()).toContain(PAUSED);
    expect(d.output()).not.toContain("prepping #41");
  });

  it("reads on after a land until the slot goes to a ticket that kept its label", async () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      launch: true,
      startingGraceMs: 500,
      gate: ["bash", "-c", "until [ -e ../gate-go ]; do sleep 0.1; done"],
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    for (const id of ["40", "41", "42", "43"]) c.setTicket(id, {});
    sh(c.wt(40), "./scripts/slice-done.sh");
    d = startDispatcher(c, args("--max", "1", "40", "41", "42", "43"));
    await d.until("1 marked done — landing one");
    c.setTicket("41", { ready: false });
    c.setTicket("42", { ready: false });
    writeFileSync(join(c.root, "gate-go"), "");

    await d.until("prepping #43");
    const landed = /\[round (\d+)\] 1 marked done/.exec(d.output())?.[1];
    expect(d.output()).toContain(`[round ${landed}] starting #43\n`);
    expect(times(PAUSED)).toBe(1);
    expect(times("#42 is paused")).toBe(1);
    expect(d.output()).not.toContain("prepping #41");
    expect(d.output()).not.toContain("prepping #42");
    expect(d.output()).not.toContain("failed to prep");
  });

  it("relaunches a slice that has a worktree, label or not", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    c.setTicket("40", {});
    const session = fakeSession(c, 40);
    sessions.push(session);
    d = startDispatcher(c, args("40"));
    await d.until("[round 1] 1 running");
    c.setTicket("40", { ready: false });
    await session.stop();

    await d.until("run because its worktree is already there");
    await d.until("✓ prepped");
    expect(d.output()).not.toContain("paused");
    expect(d.output()).not.toContain("failed to prep");
  });

  it("does not pause a ticket that was named without the label from the start", async () => {
    c = wave();
    c.setTicket("41", { ready: false });
    d = startDispatcher(c, args("--max", "1", "40", "41"));
    await d.until("[round 1] 1 running · 1 queued");
    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until("prepping #41");
    await d.until("not labelled ready, run because it was named");
    expect(d.output()).not.toContain("paused");
  });
});
