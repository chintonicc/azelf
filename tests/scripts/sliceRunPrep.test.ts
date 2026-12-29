import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  azelfCli,
  endConsumer,
  fakeSession,
  git,
  makeConsumer,
  runDispatcher,
  sh,
  shResult,
  startDispatcher,
} from "./fixture";
import { endAfterEach, sessions } from "./runFixture";

/**
 * What a worktree gets before its session starts: slice-session.sh's prep and
 * `azelf provision`.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

describe("slice-session.sh and .slice-refs.md", () => {
  const SENTENCE =
    "The tickets and comments this ticket names are in .slice-refs.md in this worktree";
  const refsFile = (fx: Consumer) => join(fx.wt(40), ".slice-refs.md");
  /** A session of #40 whose agent writes its prompt next to the worktree. */
  const session = (threads: boolean) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      threads,
      agent: ["bash", "-c", 'printf "%s" "$0" > ../prompt.txt'],
    });
    c = fx;
    return fx;
  };
  const start = (fx: Consumer) => {
    const out = sh(fx.main, "./scripts/slice-session.sh 40");
    return { out, prompt: readFileSync(join(fx.root, "prompt.txt"), "utf8") };
  };

  it("writes what the ticket names, and the prompt says so", () => {
    const fx = session(true);
    fx.setTicket("40", {
      body: "See #7 and other/repo#8.",
      comments: [{ author: "alex", at: "then", body: "OWN-COMMENT" }],
    });
    fx.setTicket("7", { title: "Seven", body: "SEVEN-BODY" });
    fx.setTicket("other/repo#8", { title: "Eight", body: "EIGHT-BODY" });

    const { out, prompt } = start(fx);

    expect(out).toContain("✓ wrote .slice-refs.md");
    const refs = readFileSync(refsFile(fx), "utf8");
    expect(refs).not.toContain("OWN-COMMENT");
    expect(refs).toContain("SEVEN-BODY");
    expect(refs).toContain("EIGHT-BODY");
    expect(prompt).toContain(SENTENCE);
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("the ticket's own comments go in .slice-ticket.md, with no file when it names nothing", () => {
    const fx = session(true);
    fx.setTicket("40", {
      body: "Just build.",
      comments: [
        { author: "alex", at: "then", body: "DO-NOT-TOUCH-THAT-FILE" },
      ],
    });

    const { prompt } = start(fx);

    const ticket = readFileSync(join(fx.wt(40), ".slice-ticket.md"), "utf8");
    expect(ticket).toContain("Just build.");
    expect(ticket).toContain("## Comments on this ticket");
    expect(ticket).toContain("### alex, then\n\nDO-NOT-TOUCH-THAT-FILE");
    expect(existsSync(refsFile(fx))).toBe(false);
    expect(prompt).not.toContain(".slice-refs.md");
  });

  it("a name that cannot be read does not stop the prep", () => {
    const fx = session(true);
    fx.setTicket("40", { body: "See #7 and #9." });
    fx.setTicket("7", { unreadable: true });
    fx.setTicket("9", { title: "Nine", body: "NINE-BODY" });

    start(fx);

    const refs = readFileSync(refsFile(fx), "utf8");
    expect(refs).toContain("could not be read: HTTP 404: Not Found");
    expect(refs).toContain("NINE-BODY");
  });

  it("a tracker without thread: no file, and no sentence", () => {
    const fx = session(false);
    fx.setTicket("40", { body: "See #7." });

    const { prompt } = start(fx);

    expect(existsSync(refsFile(fx))).toBe(false);
    expect(prompt).not.toContain(".slice-refs.md");
  });

  it("nothing named: an old file goes, and no sentence", () => {
    const fx = session(true);
    fx.setTicket("40", { body: "Just build." });
    writeFileSync(refsFile(fx), "stale\n");

    const { prompt } = start(fx);

    expect(existsSync(refsFile(fx))).toBe(false);
    expect(prompt).not.toContain(".slice-refs.md");
  });

  it("where git does not ignore it: no file, and the hint", () => {
    const fx = session(true);
    fx.setTicket("40", { body: "See #7." });
    fx.setTicket("7", { title: "Seven" });
    const exclude = join(fx.main, ".git", "info", "exclude");
    writeFileSync(
      exclude,
      readFileSync(exclude, "utf8").replace(".slice-refs.md\n", ""),
    );

    const { out, prompt } = start(fx);

    expect(existsSync(refsFile(fx))).toBe(false);
    expect(out).toContain("no .slice-refs.md: git does not ignore it here yet");
    expect(prompt).not.toContain(".slice-refs.md");
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });
});

describe("slice-session.sh and .slice-parent.md", () => {
  const prep = (body: string) => {
    const fx = makeConsumer({ worktrees: [40], agent: ["true"] });
    c = fx;
    fx.setTicket("40", { body });
    fx.setTicket("17", { title: "Spec: the feed", body: "PARENT-BODY" });
    return fx;
  };

  it("writes the parent for a child, and names both files", () => {
    const fx = prep("Build.\n\n## Parent\n\n#17\n");
    const out = sh(fx.main, "./scripts/slice-session.sh 40");
    expect(readFileSync(join(fx.wt(40), ".slice-parent.md"), "utf8")).toBe(
      "# #17 — Spec: the feed\n\n\n\n---\n\nPARENT-BODY\n",
    );
    expect(out).toContain(
      "your ticket is in .slice-ticket.md, and the spec it hangs under in .slice-parent.md",
    );
    // Ignored, so the worktree is still clean and still lands.
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("writes none for a ticket with no parent, and removes a stale one", () => {
    const fx = prep("Build.");
    writeFileSync(join(fx.wt(40), ".slice-parent.md"), "stale\n");
    const out = sh(fx.main, "./scripts/slice-session.sh 40 --prep-only");
    expect(existsSync(join(fx.wt(40), ".slice-parent.md"))).toBe(false);
    expect(out).not.toContain(".slice-parent.md");
  });

  it("writes none where git would not ignore it, and says why", () => {
    const fx = prep("Build.\n\n## Parent\n\n#17\n");
    // A checkout whose exclude block predates the file.
    const exclude = join(fx.main, ".git", "info", "exclude");
    writeFileSync(
      exclude,
      readFileSync(exclude, "utf8").replace(".slice-parent.md\n", ""),
    );
    const out = sh(fx.main, "./scripts/slice-session.sh 40 --prep-only");
    expect(existsSync(join(fx.wt(40), ".slice-parent.md"))).toBe(false);
    expect(out).toContain("run `azelf init` once");
  });
});

describe("slice-session.sh --prep-only by hand", () => {
  it("says it was not launched, and how to launch it", () => {
    c = makeConsumer({ worktrees: [40], agent: ["true"] });
    const out = sh(c.main, "./scripts/slice-session.sh 40 --prep-only");
    expect(out).toContain("✓ prepped, not launched — worktree ready at");
    expect(out).toContain("launch it with:");
  });
});

/**
 * The prep's install step is the config's `install`, else what the lockfile
 * says — never a `bun install` written into the script. A repo with no
 * package.json (a Python service) lost every session to bun's exit 1 before
 * its ticket was written, and an npm repo got an untracked bun.lock in every
 * worktree. See scripts/slice-install.ts.
 */
describe("the prep's install step", () => {
  it("installs nothing where there is no package.json, and says why", () => {
    // `resolve` gives the config a fake agent without `agent`, which is the
    // option that writes a package.json into the fixture.
    c = makeConsumer({ worktrees: [40], resolve: ["true"] });
    const out = sh(c.main, "./scripts/slice-session.sh 40 --prep-only");
    expect(out).toContain(
      "no install step (no package.json — nothing to install)",
    );
    expect(out).not.toContain("bun install");
    expect(out).toContain("✓ prepped, not launched");
  });

  it("installs nothing when the config says [], whatever the checkout holds", () => {
    c = makeConsumer({
      worktrees: [40],
      agent: ["true"],
      configExtra: "install: [],",
    });
    const out = sh(c.main, "./scripts/slice-session.sh 40 --prep-only");
    expect(out).toContain("no install step (install: [] in slice.config.ts)");
    expect(existsSync(join(c.wt(40), "node_modules"))).toBe(false);
  });

  it("runs the configured command in the worktree, and names it", () => {
    c = makeConsumer({
      worktrees: [40],
      agent: ["true"],
      configExtra: 'install: ["touch", "../installed-marker"],',
    });
    const out = sh(c.main, "./scripts/slice-session.sh 40 --prep-only");
    expect(out).toContain(
      "✓ dependencies installed (touch ../installed-marker)",
    );
    expect(existsSync(join(c.root, "installed-marker"))).toBe(true);
  });

  /**
   * A plain `bun install` with no lockfile writes a bun.lock that git does not
   * track, and slice-done.sh refuses a dirty tree. The frozen form installs
   * and writes none (bun 1.3.5). The dependency is a `file:` one, so no network.
   */
  it("leaves no bun.lock behind where package.json has no lockfile", () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    mkdirSync(join(c.main, "dep"));
    writeFileSync(
      join(c.main, "dep", "package.json"),
      '{ "name": "dep", "version": "1.0.0" }\n',
    );
    writeFileSync(
      join(c.main, "package.json"),
      '{ "name": "fx", "dependencies": { "dep": "file:./dep" } }\n',
    );
    git(c.main, "add", "-A");
    git(c.main, "commit", "-qm", "chore: a dependency, and no lockfile");
    git(c.main, "push", "-q", "origin", "main");

    const out = sh(c.main, "./scripts/slice-session.sh 40 --prep-only");

    expect(out).toContain(
      "✓ dependencies installed (bun install --frozen-lockfile)",
    );
    expect(existsSync(join(c.wt(40), "node_modules", "dep"))).toBe(true);
    expect(existsSync(join(c.wt(40), "bun.lock"))).toBe(false);
    expect(git(c.wt(40), "status", "--porcelain")).toBe("");
  });

  it("fails the prep when the configured command fails, naming it", () => {
    c = makeConsumer({
      worktrees: [40],
      agent: ["true"],
      configExtra: 'install: ["false"],',
    });
    const r = shResult(c.main, "./scripts/slice-session.sh 40 --prep-only");
    expect(r.ok).toBe(false);
    expect(r.out).toContain("error: 'false' failed in the new worktree.");
  });

  it("the config refuses an install that is not a list of words", async () => {
    for (const value of ['"npm ci"', '["npm", ""]']) {
      c = makeConsumer({ configExtra: `install: ${value},` });
      const r = runDispatcher(c, ["--plan"]);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("install must be an array of non-empty strings");
      await endConsumer(c);
    }
  });
});

/**
 * bun 1.5.0's plain install rewrote a lockfile that matched, so the prep's is
 * the frozen form. That one refuses a lockfile that does not match, which is
 * right for the base's and wrong for a slice whose session has changed
 * package.json and not the lockfile yet. `file:` dependencies, so no network.
 */
describe("the prep and bun's lockfile", () => {
  const pkg = (...deps: string[]) =>
    `${JSON.stringify({
      name: "fx",
      dependencies: Object.fromEntries(deps.map((d) => [d, `file:./${d}`])),
    })}\n`;
  const FROZEN = "✓ dependencies installed (bun install --frozen-lockfile)";
  const PLAIN = "✓ dependencies installed (bun install)";
  const BASE = (lock: string) =>
    `${lock} does not match package.json on main, where this slice was cut: run 'bun install' on main, commit ${lock}, then`;
  const prep = (fx: Consumer) =>
    shResult(fx.main, "./scripts/slice-session.sh 40 --prep-only");
  const lockOf = (fx: Consumer) =>
    readFileSync(join(fx.wt(40), "bun.lock"), "utf8");

  /** A pushed base with `one` in its package.json and its lockfile. */
  const locked = (lock = "bun.lock", configExtra = "") => {
    const fx = makeConsumer({ remote: true, agent: ["true"], configExtra });
    c = fx;
    for (const d of ["one", "two"]) {
      mkdirSync(join(fx.main, d));
      writeFileSync(
        join(fx.main, d, "package.json"),
        `{ "name": "${d}", "version": "1.0.0" }\n`,
      );
    }
    writeFileSync(join(fx.main, "package.json"), pkg("one"));
    appendFileSync(
      join(fx.main, ".git", "info", "exclude"),
      "\nnode_modules/\n",
    );
    if (lock === "bun.lockb") {
      writeFileSync(
        join(fx.main, "bunfig.toml"),
        "[install]\nsaveTextLockfile = false\n",
      );
    }
    sh(fx.main, "bun install");
    expect(existsSync(join(fx.main, lock))).toBe(true);
    push(fx, "chore: a dependency and its lockfile");
    return fx;
  };
  const push = (fx: Consumer, message: string) => {
    git(fx.main, "add", "-A");
    git(fx.main, "commit", "-qm", message);
    git(fx.main, "push", "-q", "origin", "main");
  };

  it.each(["bun.lock", "bun.lockb"])(
    "installs a fresh worktree frozen, and leaves %s as the base has it",
    (lock) => {
      const fx = locked(lock);

      const r = prep(fx);

      expect(r.out).toContain(FROZEN);
      expect(r.ok).toBe(true);
      expect(existsSync(join(fx.wt(40), "node_modules", "one"))).toBe(true);
      expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
    },
  );

  it.each([
    ["not committed", false],
    ["committed", true],
  ])(
    "starts a slice again whose package.json changed and whose lockfile did not, %s",
    (_, committed) => {
      const fx = locked();
      expect(prep(fx).ok).toBe(true);
      writeFileSync(join(fx.wt(40), "package.json"), pkg("one", "two"));
      if (committed) git(fx.wt(40), "commit", "-qam", "feat: two");

      const r = prep(fx);

      expect(r.out).toContain(
        "this slice changed package.json and bun.lock does not have it yet — running 'bun install', which updates bun.lock",
      );
      expect(r.out).toContain(PLAIN);
      expect(r.ok).toBe(true);
      expect(existsSync(join(fx.wt(40), "node_modules", "two"))).toBe(true);
      expect(lockOf(fx)).toContain('"two"');

      // The lockfile has it now, so the next start is frozen again.
      expect(prep(fx).out).toContain(FROZEN);
    },
  );

  it("does not go back to the plain form for a failure that is not the lockfile's", () => {
    const fx = locked();
    expect(prep(fx).ok).toBe(true);
    writeFileSync(
      join(fx.wt(40), "package.json"),
      pkg("one").replace(
        '"name":"fx"',
        '"name":"fx","scripts":{"postinstall":"echo ran >> ../ran; exit 1"}',
      ),
    );
    const before = lockOf(fx);

    const r = prep(fx);

    expect(r.ok).toBe(false);
    expect(r.out).toContain("error: 'bun install --frozen-lockfile' failed");
    expect(r.out).not.toContain("running 'bun install'");
    expect(r.out).not.toContain(BASE("bun.lock"));
    expect(readFileSync(join(fx.root, "ran"), "utf8")).toBe("ran\n");
    expect(lockOf(fx)).toBe(before);
  });

  it("does not blame the base, or repair it, when the slice broke the lockfile itself", () => {
    const fx = locked();
    expect(prep(fx).ok).toBe(true);
    writeFileSync(join(fx.wt(40), "bun.lock"), "broken\n");

    const r = prep(fx);

    expect(r.ok).toBe(false);
    expect(r.out).not.toContain(BASE("bun.lock"));
    expect(lockOf(fx)).toBe("broken\n");
  });

  it("fails on a base whose lockfile does not match, says what to do there, and starts once that is done", () => {
    const fx = locked();
    writeFileSync(join(fx.main, "package.json"), pkg("one", "two"));
    push(fx, "chore: a dependency, without the lockfile");

    const r = prep(fx);

    expect(r.ok).toBe(false);
    expect(r.out).toContain("lockfile had changes, but lockfile is frozen");
    expect(r.out).toContain(`${BASE("bun.lock")} start #40 again.`);
    // The branch goes too: it would keep the next start on the old base.
    expect(existsSync(fx.wt(40))).toBe(false);
    expect(git(fx.main, "branch", "--list", "ticket/40")).toBe("");

    sh(fx.main, "bun install");
    push(fx, "chore: the lockfile");
    const again = prep(fx);
    expect(again.out).toContain(FROZEN);
    expect(again.ok).toBe(true);
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("keeps a branch it did not make, and says to rebase it", () => {
    const fx = locked();
    writeFileSync(join(fx.main, "package.json"), pkg("one", "two"));
    push(fx, "chore: a dependency, without the lockfile");
    git(fx.main, "branch", "ticket/40");

    const r = prep(fx);

    expect(r.ok).toBe(false);
    expect(r.out).toContain(
      `${BASE("bun.lock")} rebase ticket/40 onto it, and start #40 again.`,
    );
    expect(existsSync(fx.wt(40))).toBe(true);
    expect(git(fx.main, "branch", "--list", "ticket/40")).toContain(
      "ticket/40",
    );
  });

  it("uses a configured install as given, with no way back", () => {
    const fx = locked(
      "bun.lock",
      'install: ["bun", "install", "--frozen-lockfile"],',
    );
    expect(prep(fx).ok).toBe(true);
    writeFileSync(join(fx.wt(40), "package.json"), pkg("one", "two"));

    const r = prep(fx);

    expect(r.ok).toBe(false);
    expect(r.out).not.toContain("running 'bun install'");
  });
});

/**
 * A prep that ran out of space partway was retried every round, and each
 * retry left another half-built worktree. The floor holds new worktrees
 * before that happens, and a prep that fails anyway cleans up after itself.
 * `bun install` fails here on a `file:` dependency that does not exist, which
 * needs no network.
 */
describe("the disk floor and a failed prep", () => {
  const BAD_PACKAGE =
    '{ "name": "fx", "dependencies": { "nope": "file:./does-not-exist" } }\n';
  const REMOVED =
    "removed the half-prepped worktree for #40 — it held nothing but a partial install";

  it("preps nothing below the floor, and stops when that is all that is left", async () => {
    c = makeConsumer({ agent: ["true"], configExtra: "minFreeDiskGb: 1e9," });

    // In the background: without the floor this run would retry its prep
    // forever, and that has to fail the test, not hang it.
    d = startDispatcher(c, ["--auto", "-y", "--interval", "1", "40"]);
    await d.until(
      "nothing can advance — nothing is running or left to land, and #40 cannot start",
    );
    await d.exited;

    const out = d.output();
    expect(out).toContain(
      "and run again:\n\n    ./scripts/azelf run --auto -y --interval 1 40\n",
    );
    expect(out).toMatch(/· disk: \d+\.\d GB free where the worktrees go/);
    const hold =
      /disk: \d+\.\d GB free where the worktrees go, below minFreeDiskGb \(1000000000\) — starting nothing until there is more/g;
    expect(out.match(hold)).toHaveLength(1);
    expect(out).not.toContain("prepping");
    expect(out).toContain("lower minFreeDiskGb in slice.config.ts");
    expect(await d.exited).toBe(1);
    expect(existsSync(c.wt(40))).toBe(false);
  });

  it("removes a worktree its failed prep created, every time, with the branch it made", async () => {
    c = makeConsumer({
      remote: true,
      agent: ["true"],
      configExtra: "minFreeDiskGb: 0,",
    });
    writeFileSync(join(c.main, "package.json"), BAD_PACKAGE);
    git(c.main, "commit", "-qam", "chore: a dependency that is not there");
    git(c.main, "push", "-q", "origin", "main");

    d = startDispatcher(c, ["--auto", "-y", "--interval", "1", "40"]);
    await d.until(new RegExp(`(${REMOVED}[\\s\\S]*){2}\\[round`));

    expect(d.output()).toContain("! #40 failed to prep — skipping this round");
    expect(d.output()).not.toContain("on existing local branch ticket/40");
    expect(existsSync(c.wt(40))).toBe(false);
    expect(git(c.main, "worktree", "list")).not.toContain("ticket-40");
    expect(git(c.main, "branch", "--list", "ticket/40")).toBe("");
  });

  it("keeps a branch that was there before the prep", () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    writeFileSync(join(c.main, "package.json"), BAD_PACKAGE);
    git(c.main, "commit", "-qam", "chore: a dependency that is not there");
    git(c.main, "push", "-q", "origin", "main");
    git(c.main, "branch", "ticket/40");

    const r = runDispatcher(c, ["--once", "-y", "40"]);

    expect(r.out).toContain(REMOVED);
    expect(existsSync(c.wt(40))).toBe(false);
    expect(git(c.main, "branch", "--list", "ticket/40")).toContain("ticket/40");
  });

  it("never removes a worktree that was there before the prep", () => {
    c = makeConsumer({ worktrees: [40], agent: ["true"] });
    writeFileSync(join(c.wt(40), "package.json"), BAD_PACKAGE);

    const r = runDispatcher(c, ["--once", "-y", "40"]);

    expect(r.out).toContain("! #40 failed to prep — skipping this round");
    expect(r.out).not.toContain("removed the half-prepped");
    expect(readFileSync(join(c.wt(40), "package.json"), "utf8")).toBe(
      BAD_PACKAGE,
    );
  });
});

/**
 * consumer-b's startPrompt named .slice-parent.md itself, so a ticket with no
 * parent was told to read it and, appended, that it was not there.
 */
describe("a startPrompt that names the parent file", () => {
  const preamble = (startPrompt: string, configExtra = "") => {
    c = makeConsumer({
      worktrees: [40],
      gate: ["true"],
      startPrompt,
      configExtra,
    });
    return runDispatcher(c, ["-y", "--once", "40"]).out;
  };
  const NAMES = "⚠ startPrompt names .slice-parent.md but has no {parent}";
  const UNUSED = "⚠ startPromptParent is set but startPrompt has no {parent}";

  it("is warned about when it has no {parent}", () => {
    const out = preamble("Lies .slice-parent.md, dann #{n}.");
    expect(out).toContain(
      `  ${NAMES}: a ticket without a parent spec is told both to read it and that it is not there. Move that sentence into startPromptParent and put {parent} where it was.`,
    );
  });

  it("is not warned about when it uses {parent}", () => {
    const out = preamble(
      "#{n}. {parent}",
      'startPromptParent: "Lies .slice-parent.md.",',
    );
    expect(out).not.toContain(NAMES);
    expect(out).not.toContain(UNUSED);
  });

  it("warns that startPromptParent goes unused without {parent}", () => {
    const out = preamble("#{n}.", 'startPromptParent: "Lies es.",');
    expect(out).toContain(UNUSED);
  });
});

/**
 * A worktree re-added by hand with `git worktree add` has the branch and
 * nothing else: none of the provisionCopy files, no install, no brief.
 */
describe("azelf provision", () => {
  const readded = () => {
    const fx = makeConsumer({
      agent: ["true"],
      configExtra: 'provisionCopy: [".env", ".env.local"],',
    });
    writeFileSync(join(fx.main, ".env"), "MAIN_ENV\n");
    writeFileSync(join(fx.main, ".env.local"), "MAIN_LOCAL\n");
    writeFileSync(
      join(fx.main, ".git", "info", "exclude"),
      `${readFileSync(
        join(fx.main, ".git", "info", "exclude"),
        "utf8",
      )}\n.env\n.env.local\n`,
    );
    fx.setTicket("40", { title: "The re-port", body: "Port it." });
    git(fx.main, "branch", "ticket/40");
    git(fx.main, "worktree", "add", "-q", fx.wt(40), "ticket/40");
    return fx;
  };

  it("copies what is missing, leaves what is there, writes the brief, and launches nothing", () => {
    c = readded();
    writeFileSync(join(c.wt(40), ".env.local"), "EDITED\n");

    const r = azelfCli(c, "provision", "40");

    expect(r.code).toBe(0);
    expect(r.out).toContain("✓ copied .env");
    expect(r.out).toContain(".env.local is already there — left as it is");
    expect(readFileSync(join(c.wt(40), ".env"), "utf8")).toBe("MAIN_ENV\n");
    expect(readFileSync(join(c.wt(40), ".env.local"), "utf8")).toBe("EDITED\n");
    expect(readFileSync(join(c.wt(40), ".slice-ticket.md"), "utf8")).toContain(
      "Port it.",
    );
    expect(existsSync(join(c.wt(40), ".slice-flags"))).toBe(false);
    expect(existsSync(join(c.wt(40), ".slice-live"))).toBe(false);
    expect(r.out).not.toContain("checking ticket");
  });

  it("re-adds the worktree from its branch when git no longer lists it", () => {
    c = readded();
    git(c.main, "worktree", "remove", "--force", c.wt(40));

    const r = azelfCli(c, "provision", "40");

    expect(r.code).toBe(0);
    expect(r.out).toContain("on existing local branch ticket/40");
    expect(readFileSync(join(c.wt(40), ".env"), "utf8")).toBe("MAIN_ENV\n");
  });

  /**
   * azelf's own files, by azelf's own list. consumer-b keeps the shims
   * untracked and named each in provisionCopy; that copy of the list was two
   * shims behind on 2026-10-30, and ten sessions in one day had no
   * ./scripts/slice-gates.sh. The prep and `provision` copy what init wrote
   * and the worktree lacks, whether or not provisionCopy names it; a tracked
   * one came with the checkout.
   */
  const untrackedOwnFiles = (fx: Consumer) => {
    // format.sh is in SHIMS and not among the fixture's tracked shims; the
    // command file likewise. Both untracked, both excluded, as on consumer-b.
    writeFileSync(
      join(fx.main, "scripts", "format.sh"),
      "#!/usr/bin/env bash\necho fmt\n",
      { mode: 0o755 },
    );
    mkdirSync(join(fx.main, ".claude", "commands"), { recursive: true });
    writeFileSync(
      join(fx.main, ".claude", "commands", "azelf.md"),
      "# /azelf\n",
    );
    appendFileSync(
      join(fx.main, ".git", "info", "exclude"),
      "scripts/format.sh\n.claude/\n",
    );
  };

  it("copies the shims and agent files the main checkout has untracked, by its own list", () => {
    c = readded();
    untrackedOwnFiles(c);

    const r = azelfCli(c, "provision", "40");

    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "✓ copied scripts/format.sh — azelf's own, untracked here",
    );
    expect(r.out).toContain(
      "✓ copied .claude/commands/azelf.md — azelf's own, untracked here",
    );
    // Tracked shims came with the checkout: nothing to copy, nothing said.
    expect(r.out).not.toContain("copied scripts/slice-done.sh");
    expect(
      statSync(join(c.wt(40), "scripts", "format.sh")).mode & 0o111,
    ).not.toBe(0);
    expect(
      readFileSync(join(c.wt(40), ".claude", "commands", "azelf.md"), "utf8"),
    ).toBe("# /azelf\n");
  });

  it("the prep copies them too, before the session is opened", () => {
    // A prep fetches origin, which `readded()` has no need of.
    c = makeConsumer({ agent: ["true"], remote: true });
    untrackedOwnFiles(c);
    c.setTicket("41", {});

    const r = runDispatcher(c, ["-y", "--once", "41"]);

    expect(r.out).toContain(`✓ prepped — worktree ready at ${c.wt(41)}`);
    expect(r.out).toContain(
      "✓ copied scripts/format.sh — azelf's own, untracked here",
    );
    expect(existsSync(join(c.wt(41), "scripts", "format.sh"))).toBe(true);
    expect(existsSync(join(c.wt(41), "scripts", "slice-done.sh"))).toBe(true);
  });

  it("refuses with neither a worktree nor a branch, and while a session runs there", () => {
    c = readded();
    const none = azelfCli(c, "provision", "41");
    expect(none.code).toBe(1);
    expect(none.out).toContain(
      "#41 has neither a worktree nor a branch 'ticket/41' — nothing to provision. azelf run 41 starts it.",
    );

    const s = fakeSession(c, 40);
    sessions.push(s);
    const busy = azelfCli(c, "provision", "40");
    expect(busy.code).toBe(1);
    expect(busy.out).toContain(
      `a session is running in ${c.wt(40)} (pid ${
        s.pid
      }) — its files would change under it. End it first.`,
    );
    expect(existsSync(join(c.wt(40), ".env"))).toBe(false);
  });
});
