import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  commitIn,
  endConsumer,
  fakeSession,
  git,
  makeConsumer,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import { RECORD_PROMPT, endAfterEach, sessions } from "./runFixture";

/**
 * Slices of one plan that touch the same files or numbers, and what a land and
 * its review know of it.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * Two siblings change one file and both apply cleanly. The one that lands
 * second is reviewed against the first, and is left a note about it while it
 * is still open. `shared.txt` has room for both edits, so no rebase conflicts.
 */
describe("a slice that lands onto a sibling's files", () => {
  const RECORD = [
    "bash",
    "-c",
    `${RECORD_PROMPT}; echo "VERDICT: PASS"`,
    "reviewer",
  ];
  const specPrompts = (fx: Consumer) =>
    readFileSync(join(fx.root, "prompts"), "utf8")
      .split("\n=====\n")
      .filter((p) => p.includes("faithfully implement the spec"));
  const BASE = "top\n\n\n\nmiddle\n\n\n\nbottom\n";

  /** A consumer whose main has shared.txt, and worktrees cut from it. */
  const siblings = (
    opts: Parameters<typeof makeConsumer>[0],
    worktrees: number[],
  ) => {
    const fx = makeConsumer({ remote: true, ...opts });
    c = fx;
    commitIn(fx.main, "shared.txt", BASE, "chore: shared");
    git(fx.main, "push", "-q", "origin", "main");
    for (const n of worktrees) {
      git(fx.main, "worktree", "add", "-q", fx.wt(n), "-b", `ticket/${n}`);
    }
    fx.setTicket("40", { title: "The guard" });
    fx.setTicket("41", { title: "The sibling" });
    commitIn(
      fx.wt(40),
      "shared.txt",
      BASE.replace("top", "top GUARD-LINE"),
      "feat: a guard every writer joins",
    );
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return fx;
  };

  it("shows the second one's review what the first landed, and leaves a note", async () => {
    const fx = siblings({ review: RECORD }, [40, 41]);
    commitIn(
      fx.wt(41),
      "shared.txt",
      BASE.replace("bottom", "bottom SIBLING"),
      "feat: the sibling",
    );
    const session = fakeSession(fx, 41);
    sessions.push(session);

    d = startDispatcher(fx, ["--review", "-y", "--interval", "1", "40", "41"]);
    await d.until("noted in #41's worktree: .slice-landed.md");
    const note = readFileSync(join(fx.wt(41), ".slice-landed.md"), "utf8");
    expect(note).toContain("## #40 — The guard");
    expect(note).toContain("- shared.txt");
    expect(note).toMatch(/ {4}[0-9a-f]+ feat: a guard every writer joins/);
    // Ignored, so the note does not make the slice dirty.
    expect(git(fx.wt(41), "status", "--porcelain")).toBe("");
    // 40's own review had nothing landed under it.
    expect(specPrompts(fx)[0]).not.toContain("LANDED WHILE");
    expect(specPrompts(fx)[0]).not.toContain("(d)");

    await session.stop();
    sh(fx.wt(41), "./scripts/slice-done.sh");
    await d.until("plan complete");

    const prompt = specPrompts(fx)[1] ?? "";
    expect(prompt).toContain("LANDED WHILE THIS SLICE WAS OPEN:");
    expect(prompt).toContain("#40 — The guard");
    expect(prompt).toContain("files this diff also changes: shared.txt");
    expect(prompt).toMatch(/[0-9a-f]+ feat: a guard every writer joins/);
    expect(prompt).toContain("+top GUARD-LINE");
    expect(prompt).toContain(" (d) something the landed work below set up");
    expect(prompt).toContain("BLOCK only for (a), (c) or (d)");
  });

  it("writes the note with review off", async () => {
    const fx = siblings({}, [40, 41]);
    commitIn(
      fx.wt(41),
      "shared.txt",
      BASE.replace("bottom", "bottom SIBLING"),
      "feat: the sibling",
    );
    sessions.push(fakeSession(fx, 41));

    d = startDispatcher(fx, ["-y", "--interval", "1", "40", "41"]);
    await d.until("noted in #41's worktree: .slice-landed.md");
    expect(existsSync(join(fx.wt(41), ".slice-landed.md"))).toBe(true);
  });

  it("says the rebase goes through when it does", async () => {
    const fx = siblings({}, [40, 41]);
    commitIn(
      fx.wt(41),
      "shared.txt",
      BASE.replace("bottom", "bottom SIBLING"),
      "feat: the sibling",
    );
    sessions.push(fakeSession(fx, 41));

    d = startDispatcher(fx, ["-y", "--interval", "1", "40", "41"]);
    await d.until("noted in #41's worktree: .slice-landed.md\n");
    const note = readFileSync(join(fx.wt(41), ".slice-landed.md"), "utf8");
    const at = git(fx.wt(41), "rev-parse", "HEAD").slice(0, 12);
    expect(note).not.toContain(".slice-baseline");
    expect(note).toContain(
      `A rebase onto main goes through cleanly (checked at ${at}, committed work only).`,
    );
    expect(note).not.toContain("Rebasing now conflicts");
  });

  // Both on the line "top": the rebase at 41's land would stop there.
  it("says the rebase conflicts, and in which files, when it does", async () => {
    const fx = siblings({}, [40, 41]);
    commitIn(
      fx.wt(41),
      "shared.txt",
      BASE.replace("top", "top SIBLING"),
      "feat: the sibling",
    );
    sessions.push(fakeSession(fx, 41));
    writeFileSync(
      join(fx.wt(41), ".slice-baseline"),
      "base: 0123456789abcdef\ncommand: true\nexit: 0\n",
    );

    d = startDispatcher(fx, ["-y", "--interval", "1", "40", "41"]);
    await d.until(
      "noted in #41's worktree: .slice-landed.md (rebase conflicts in shared.txt)",
    );
    const note = readFileSync(join(fx.wt(41), ".slice-landed.md"), "utf8");
    expect(note).toContain(
      "### Rebasing now conflicts\n\nA rebase of this branch onto main conflicts in:\n- shared.txt\n",
    );
    expect(note).toContain(
      "Then run `./scripts/slice-refresh.sh`, which installs and regenerates what the base brought, commit what it changed, and run the gates again.",
    );
    expect(note).toContain("Rebase onto main in this worktree now");
    expect(note).toContain(
      "Your .slice-baseline is on 0123456789ab; the base has moved since.",
    );
    expect(note).not.toContain("goes through cleanly");
  });

  it("names a conflicting file with an umlaut as it is, not as git quotes it", async () => {
    const fx = siblings({}, [40, 41]);
    // 40 is marked done by now, so its second file needs a new marker.
    commitIn(fx.wt(40), "ü.txt", "40\n", "feat: ü in 40");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    commitIn(fx.wt(41), "ü.txt", "41\n", "feat: ü in 41");
    sessions.push(fakeSession(fx, 41));

    d = startDispatcher(fx, ["-y", "--interval", "1", "40", "41"]);
    await d.until(
      "noted in #41's worktree: .slice-landed.md (rebase conflicts in ü.txt)",
    );
    const note = readFileSync(join(fx.wt(41), ".slice-landed.md"), "utf8");
    expect(note).toContain(
      "A rebase of this branch onto main conflicts in:\n- ü.txt\n",
    );
  });

  it("says neither on a git without merge-tree --write-tree", async () => {
    const fx = siblings({}, [40, 41]);
    commitIn(
      fx.wt(41),
      "shared.txt",
      BASE.replace("top", "top SIBLING"),
      "feat: the sibling",
    );
    sessions.push(fakeSession(fx, 41));
    const realGit = spawnSync("bash", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    const bin = join(fx.root, "old-git");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/usr/bin/env bash
if [[ " $* " == *" merge-tree --write-tree "* ]]; then
  echo "usage: git merge-tree [--write-tree] [<options>] <branch1> <branch2>" >&2
  exit 129
fi
exec ${realGit} "$@"
`,
    );
    chmodSync(join(bin, "git"), 0o755);

    d = startDispatcher(fx, ["-y", "--interval", "1", "40", "41"], {
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    await d.until("noted in #41's worktree: .slice-landed.md\n");
    const note = readFileSync(join(fx.wt(41), ".slice-landed.md"), "utf8");
    expect(note).toContain("- shared.txt");
    expect(note).not.toContain("Rebasing now conflicts");
    expect(note).not.toContain("goes through cleanly");
  });

  it("shows nothing to a slice that was prepped after the land", async () => {
    const fx = siblings({ review: RECORD, agent: ["true"] }, [40]);
    fx.setTicket("41", { blockedBy: ["40"] });

    d = startDispatcher(fx, ["--review", "-y", "--interval", "1", "40", "41"]);
    await d.until(`✓ prepped — worktree ready at ${fx.wt(41)}`);
    commitIn(
      fx.wt(41),
      "shared.txt",
      BASE.replace("top", "top GUARD-LINE").replace("bottom", "bottom SIBLING"),
      "feat: the sibling",
    );
    sh(fx.wt(41), "./scripts/slice-done.sh");
    await d.until("plan complete");

    expect(specPrompts(fx)).toHaveLength(2);
    expect(specPrompts(fx)[1]).not.toContain("LANDED WHILE");
    expect(existsSync(join(fx.wt(41), ".slice-landed.md"))).toBe(false);
    expect(d.output()).not.toContain("noted in");
  });
});

/**
 * The overlap report asks git whether a pair will conflict. Two slices that
 * raised one inventory total by one (consumer-b, #89 and #109) shared a file
 * and conflicted at the land; the report used to say the opposite — "edits
 * that CLASH are already caught, these apply cleanly" — and the second to land
 * was parked at its rebase an hour later.
 */
describe("which overlaps will conflict", () => {
  // The base has a five-line file, and both slices are cut on top of it.
  const onFile = () => {
    const fx = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      agent: ["true"],
    });
    commitIn(fx.main, "n.txt", "1\n2\n3\n4\n5\n", "chore: n");
    git(fx.main, "push", "-q", "origin", "main");
    for (const n of [40, 41]) git(fx.wt(n), "rebase", "-q", "main");
    return fx;
  };

  it("says a pair that edits one line will conflict, and names the file", () => {
    c = onFile();
    commitIn(c.wt(40), "n.txt", "1\n2\n3a\n4\n5\n", "feat: 40");
    commitIn(c.wt(41), "n.txt", "1\n2\n3b\n4\n5\n", "feat: 41");
    sessions.push(fakeSession(c, 40), fakeSession(c, 41));

    const r = runDispatcher(c, ["-y", "--once", "40", "41"]);

    expect(r.out).toContain(
      "⚠ slices will conflict at the land\n     #40 #41  n.txt",
    );
    expect(r.out).toContain("meets this at its rebase: the resolver,");
    expect(r.out).not.toContain("editing the same files");
  });

  it("keeps a pair that merges clean under the soft warning", () => {
    c = onFile();
    commitIn(c.wt(40), "n.txt", "1a\n2\n3\n4\n5\n", "feat: 40");
    commitIn(c.wt(41), "n.txt", "1\n2\n3\n4\n5b\n", "feat: 41");
    sessions.push(fakeSession(c, 40), fakeSession(c, 41));

    const r = runDispatcher(c, ["-y", "--once", "40", "41"]);

    expect(r.out).toContain(
      "⚠ slices are editing the same files\n     #40 #41  n.txt",
    );
    expect(r.out).toContain("merge cleanly onto each other");
    expect(r.out).not.toContain("will conflict at the land");
  });

  it("reprints when a later commit turns clean into a conflict", async () => {
    c = onFile();
    commitIn(c.wt(40), "n.txt", "1a\n2\n3\n4\n5\n", "feat: 40");
    commitIn(c.wt(41), "n.txt", "1\n2\n3\n4\n5b\n", "feat: 41");
    sessions.push(fakeSession(c, 40), fakeSession(c, 41));

    d = startDispatcher(c, ["-y", "--interval", "1", "40", "41"]);
    await d.until("⚠ slices are editing the same files");
    commitIn(c.wt(41), "n.txt", "1b\n2\n3\n4\n5b\n", "feat: 41 again");
    await d.until("⚠ slices will conflict at the land\n     #40 #41  n.txt");
  });

  // Before 2.38 git has no `merge-tree --write-tree`. A `git` first on PATH
  // that refuses the flag the way an old one does, and is the real one for
  // everything else. It speaks German unless it is asked for English, as one
  // with its translations installed does on a German machine.
  it("falls back to file names, once, on a git without merge-tree --write-tree", () => {
    c = onFile();
    commitIn(c.wt(40), "n.txt", "1\n2\n3a\n4\n5\n", "feat: 40");
    commitIn(c.wt(41), "n.txt", "1\n2\n3b\n4\n5\n", "feat: 41");
    sessions.push(fakeSession(c, 40), fakeSession(c, 41));
    const realGit = spawnSync("bash", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    const bin = join(c.root, "old-git");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/usr/bin/env bash
if [[ " $* " == *" merge-tree --write-tree "* ]]; then
  if [[ "$LANGUAGE" == en ]]; then
    echo "error: unknown option \\\`write-tree'" >&2
    echo "usage: git merge-tree [--write-tree] [<options>] <branch1> <branch2>" >&2
  else
    echo "Fehler: Unbekannte Option: \\\`write-tree'" >&2
    echo "Verwendung: git merge-tree [--write-tree] [<Optionen>] <Branch1> <Branch2>" >&2
  fi
  exit 129
fi
exec ${realGit} "$@"
`,
    );
    chmodSync(join(bin, "git"), 0o755);

    const r = runDispatcher(c, ["-y", "--once", "40", "41"], {
      env: { PATH: `${bin}:${process.env.PATH}` },
    });

    expect(r.out).toContain(
      "note: this git cannot say which overlapping slices will conflict (error: unknown option `write-tree'); git 2.38 or later can.",
    );
    expect(r.out.match(/this git cannot say/g)?.length).toBe(1);
    expect(r.out).toContain(
      "⚠ slices are editing the same files\n     #40 #41  n.txt",
    );
    expect(r.out).toContain(
      "A land rebases, so edits that CLASH are caught there.",
    );
    expect(r.out).not.toContain("will conflict at the land");
  });

  // Git exits 1 for a ref it cannot merge too, the code of a conflict, with
  // no tree on line 1. The real git's own answer, for a ref that is not there
  // while the file `gone` is.
  it("does not call a pair clean when git cannot merge a ref, and asks again", async () => {
    c = onFile();
    commitIn(c.wt(40), "n.txt", "1\n2\n3a\n4\n5\n", "feat: 40");
    commitIn(c.wt(41), "n.txt", "1\n2\n3b\n4\n5\n", "feat: 41");
    sessions.push(fakeSession(c, 40), fakeSession(c, 41));
    const realGit = spawnSync("bash", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    const bin = join(c.root, "no-ref-git");
    const gone = join(c.root, "gone");
    mkdirSync(bin);
    writeFileSync(gone, "");
    writeFileSync(
      join(bin, "git"),
      `#!/usr/bin/env bash
if [[ " $* " == *" merge-tree "* && -e "${gone}" ]]; then
  exec ${realGit} "\${@:1:$#-1}" nosuch
fi
exec ${realGit} "$@"
`,
    );
    chmodSync(join(bin, "git"), 0o755);

    d = startDispatcher(c, ["-y", "--interval", "1", "40", "41"], {
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    await d.until("Uncommitted work is not visible here.");
    expect(d.output()).toContain(
      "⚠ slices are editing the same files\n     #40 #41  n.txt",
    );
    expect(d.output()).toContain(
      "git could not say whether these conflict: #40 #41",
    );
    expect(d.output()).not.toContain("merge cleanly onto each other");
    expect(d.output()).not.toContain("will conflict at the land");

    // Neither branch moves: only an answer that was not kept can change.
    rmSync(gone);
    await d.until("⚠ slices will conflict at the land\n     #40 #41  n.txt");
  });
});

/**
 * Two slices cut from one base both take the next ADR number under different
 * names: no rebase stops, and the base would end with two of one number.
 * Here main's 0002-x.md stands for the slice that landed first; ticket/40
 * added 0002-b.md and a note that names it.
 */
describe("a file added under a number the base took meanwhile", () => {
  const ADR = "docs/adr";

  const taken = (opts: Parameters<typeof makeConsumer>[0] = {}) => {
    const fx = makeConsumer({ worktrees: [40], remote: true, ...opts });
    mkdirSync(join(fx.main, ADR), { recursive: true });
    commitIn(fx.main, `${ADR}/0001-a.md`, "# 1. a\n", "docs: adr 1");
    git(fx.wt(40), "rebase", "-q", "main");
    mkdirSync(join(fx.wt(40), ADR), { recursive: true });
    commitIn(fx.wt(40), `${ADR}/0002-b.md`, "# ADR 0002: b\n", "docs: adr b");
    commitIn(fx.wt(40), "NOTES.md", "see ADR 0002 (0002-b.md)\n", "docs: note");
    commitIn(fx.main, `${ADR}/0002-x.md`, "# 2. x\n", "docs: adr x");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return fx;
  };

  const auto = ["--auto", "--once", "-y", "--no-review", "40"];

  it("parks without a resolver, and names the file and the next free number", () => {
    c = taken();

    const r = runDispatcher(c, [...auto, "--no-auto-resolve"]);

    expect(r.out).toContain(
      `#40 did not land — ${ADR}/0002-b.md takes a number main already has for ${ADR}/0002-x.md — the next free one is ${ADR}/0003-b.md. Rename it in the worktree, fix what refers to it, and commit`,
    );
    expect(existsSync(join(c.main, ADR, "0002-b.md"))).toBe(false);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("docs: adr x");
  });

  it("renames the file, lets the agent fix the references, and lands", () => {
    c = taken({
      resolve: [
        "bash",
        "-c",
        `printf '%s\\n' "$1" > ../prompt; perl -pi -e 's/0002/0003/g' NOTES.md ${ADR}/0003-b.md`,
        "resolver",
      ],
    });

    const r = runDispatcher(c, auto);

    expect(r.out).toContain(`${ADR}/0002-b.md → ${ADR}/0003-b.md`);
    expect(r.out).toContain("✓ renamed and committed — the gates run next");
    expect(r.code).toBe(0);
    expect(readFileSync(join(c.main, ADR, "0003-b.md"), "utf8")).toBe(
      "# ADR 0003: b\n",
    );
    expect(readFileSync(join(c.main, ADR, "0002-x.md"), "utf8")).toBe(
      "# 2. x\n",
    );
    expect(existsSync(join(c.main, ADR, "0002-b.md"))).toBe(false);
    expect(readFileSync(join(c.main, "NOTES.md"), "utf8")).toBe(
      "see ADR 0003 (0003-b.md)\n",
    );
    expect(git(c.main, "log", "-1", "--format=%s")).toBe(
      `chore: renumber ${ADR}/0002-b.md → ${ADR}/0003-b.md — main took the number`,
    );
    const prompt = readFileSync(join(c.root, "prompt"), "utf8");
    expect(prompt).toContain(`main's ${ADR}/0002-x.md keeps the old number`);
    expect(prompt).toMatch(/ {3}NOTES\.md\n/);
  });

  it("throws the renumbering away when the agent edits a file the slice does not", () => {
    c = taken({
      resolve: ["bash", "-c", `echo oops >> ${ADR}/0001-a.md`, "resolver"],
    });

    const r = runDispatcher(c, auto);

    expect(r.out).toContain(
      `✗ renumbering rejected — it changed ${ADR}/0001-a.md, which this slice does not`,
    );
    expect(r.out).toContain("#40 did not land");
    // Rebased onto main, as a land does first, and nothing on top.
    expect(git(c.wt(40), "log", "-2", "--format=%s")).toBe(
      "docs: note\ndocs: adr b",
    );
    expect(git(c.wt(40), "status", "--porcelain")).toBe("");
    expect(existsSync(join(c.wt(40), ADR, "0002-b.md"))).toBe(true);
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("docs: adr x");
  });

  it("lands as it is in a directory numberedIgnore names", () => {
    c = taken({ configExtra: `numberedIgnore: ["${ADR}/"],` });

    const r = runDispatcher(c, [...auto, "--no-auto-resolve"]);

    expect(r.code).toBe(0);
    expect(existsSync(join(c.main, ADR, "0002-b.md"))).toBe(true);
    expect(existsSync(join(c.main, ADR, "0002-x.md"))).toBe(true);
  });

  it("warns while both slices are open", () => {
    c = makeConsumer({ worktrees: [40, 41], remote: true });
    for (const [n, name] of [
      [40, "0002-b.md"],
      [41, "0002-c.md"],
    ] as const) {
      mkdirSync(join(c.wt(n), ADR), { recursive: true });
      commitIn(c.wt(n), `${ADR}/${name}`, "x\n", `docs: ${name}`);
    }

    const r = runDispatcher(c, ["--once", "-y", "--no-start", "40", "41"]);

    expect(r.out).toContain("⚠ slices are adding files under the same number");
    expect(r.out).toContain(`#40 #41  ${ADR}/0002-b.md  ${ADR}/0002-c.md`);
    expect(r.out).not.toContain("editing the same files");
  });

  it("the config refuses a numberedIgnore that is not a list of relative patterns", async () => {
    for (const [value, says] of [
      ['"docs/adr/"', "numberedIgnore must be an array of path patterns"],
      [
        '["./docs/adr/"]',
        'numberedIgnore[0] ("./docs/adr/") must be repo-relative',
      ],
    ]) {
      c = makeConsumer({ configExtra: `numberedIgnore: ${value},` });
      const r = runDispatcher(c, ["--plan"]);

      expect(r.code).not.toBe(0);
      expect(r.out).toContain(says);
      await endConsumer(c);
    }
  });
});

/**
 * `testOnBase`: the test files a slice adds or changes are run against the
 * base as it was before the slice, in a throwaway worktree, and the result
 * goes into the spec review's prompt. Here a "test" is a shell script, and
 * the runner runs each one.
 */
describe("new tests run against the base", () => {
  const RECORD = [
    "bash",
    "-c",
    `${RECORD_PROMPT}; echo "VERDICT: PASS"`,
    "reviewer",
  ];
  const TEST_ON_BASE = `testOnBase: { command: (files) => ["bash", "-c", 'for f in "$@"; do bash "$f" || exit 1; done', "runner", ...files] },`;
  const specPrompt = (fx: Consumer) =>
    readFileSync(join(fx.root, "prompts"), "utf8")
      .split("\n=====\n")
      .find((p) => p.includes("faithfully implement the spec")) ?? "";
  const noThrowaway = (fx: Consumer) => {
    expect(existsSync(`${fx.wt(40)}-base-test`)).toBe(false);
    expect(git(fx.main, "worktree", "list")).not.toContain("base-test");
  };
  /** A slice with a.test.sh running `test`, and fix.txt beside it. */
  const slice = (test: string, configExtra = TEST_ON_BASE) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      review: RECORD,
      configExtra,
    });
    c = fx;
    commitIn(fx.wt(40), "fix.txt", "fix\n", "fix: the fix");
    commitIn(fx.wt(40), "a.test.sh", test, "test: the fix");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return fx;
  };
  const ARGS = ["--review", "-y", "--interval", "1", "40"];

  it("tells the review the tests fail on the base", () => {
    const fx = slice("test -f fix.txt || { echo FIX-MISSING; exit 1; }\n");
    // A throwaway worktree a crashed run left behind is in the way.
    git(fx.main, "worktree", "add", "-q", "--detach", `${fx.wt(40)}-base-test`);

    const r = runDispatcher(fx, ARGS);

    expect(r.out).toContain("new tests on base: fail (expected for a fix)");
    const prompt = specPrompt(fx);
    expect(prompt).toContain("NEW TESTS AGAINST THE BASE:");
    expect(prompt).toContain("only these files from the slice:\na.test.sh\n");
    expect(prompt).toContain(
      "result: exited 1 — the tests FAIL on the base\nlast 40 lines of output:\nFIX-MISSING",
    );
    expect(r.out).toContain("landing #40");
    noThrowaway(fx);
  });

  it("tells the review when they pass on the base", () => {
    const fx = slice("echo ALWAYS-GREEN\n");

    const r = runDispatcher(fx, ARGS);

    expect(r.out).toContain("new tests on base: pass\n");
    expect(specPrompt(fx)).toContain(
      "result: exited 0 — the tests PASS on the base\nlast 40 lines of output:\nALWAYS-GREEN",
    );
    noThrowaway(fx);
  });

  it("runs nothing when the config leaves it out", () => {
    const fx = slice("echo ALWAYS-GREEN\n", "");

    const r = runDispatcher(fx, ARGS);

    expect(r.out).not.toContain("new tests on base");
    expect(specPrompt(fx)).not.toContain("NEW TESTS");
    expect(r.out).toContain("landing #40");
    noThrowaway(fx);
  });

  it("says nothing for a slice that touches no test file", () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      review: RECORD,
      configExtra: TEST_ON_BASE,
    });
    c = fx;
    commitIn(fx.wt(40), "fix.txt", "fix\n", "fix: the fix");
    sh(fx.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(fx, ARGS);

    expect(r.out).not.toContain("new tests on base");
    expect(specPrompt(fx)).not.toContain("NEW TESTS");
  });

  it("skips a slice that changes a manifest, and says so in the report", () => {
    const fx = slice("exit 1\n");
    sh(fx.wt(40), "rm .slice-ready-to-land");
    commitIn(fx.wt(40), "package.json", "{}\n", "chore: a dependency");
    sh(fx.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(fx, ARGS);

    expect(r.out).toContain(
      "new tests on base: skipped — the slice changes package.json",
    );
    expect(r.out).toContain(
      "(new tests on base: skipped — the slice changes package.json",
    );
    expect(specPrompt(fx)).not.toContain("NEW TESTS");
    expect(r.out).toContain("landing #40");
    noThrowaway(fx);
  });

  it("removes the worktree when the command times out, and still lands", async () => {
    const fx = slice("sleep 30\n");

    d = startDispatcher(fx, ARGS, {
      env: { SLICE_TEST_ON_BASE_TIMEOUT_SECONDS: "1" },
    });
    await d.until("plan complete");

    expect(d.output()).toContain(
      "new tests on base: skipped — the command did not finish in 1s",
    );
    expect(specPrompt(fx)).not.toContain("NEW TESTS");
    noThrowaway(fx);
  });
});
