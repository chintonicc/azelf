import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
  shResult,
  startDispatcher,
  startScript,
} from "./fixture";
import { RECORD_PROMPT, endAfterEach } from "./runFixture";

/**
 * The gates: at the land, under `--gates`, and as `azelf gates` and
 * `azelf on-base` from inside the worktree.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

describe("a red gate's whole output", () => {
  /** A gate that prints the red part first and a long table after it. */
  const LONG = [
    "bash",
    "-c",
    'echo "RED-PART-NAME"; for i in $(seq 40); do echo "row $i"; done; exit 1',
  ];
  const gateRun = (gate: string[]) => {
    const fx = makeConsumer({ worktrees: [40], gate });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    return { fx, r: runDispatcher(fx, ["--gates", "40"]) };
  };
  const logOf = (fx: Consumer) =>
    join(fx.wt(40), ".slice-reviews", "last-gate.log");

  it("is kept and named when the lines shown are not all of it, and the tree stays clean", () => {
    const { fx, r } = gateRun(LONG);

    expect(r.code).toBe(1);
    expect(r.out).toContain("row 40");
    // Not among the lines shown; the gate's name is its script, which has it.
    expect(r.out).not.toMatch(/^ *RED-PART-NAME$/m);
    expect(r.out).toContain(`whole output: ${logOf(fx)}`);
    const log = readFileSync(logOf(fx), "utf8");
    expect(log).toContain("RED-PART-NAME");
    expect(log).toContain("row 40");
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("writes nothing when it was all shown", () => {
    const { fx, r } = gateRun(["bash", "-c", 'echo "short"; exit 1']);

    expect(r.code).toBe(1);
    expect(r.out).toContain("short");
    expect(r.out).not.toContain("whole output");
    expect(existsSync(logOf(fx))).toBe(false);
  });

  it("writes nothing where git does not ignore it, and the gate still reports", () => {
    const fx = makeConsumer({ worktrees: [40], gate: LONG });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    const exclude = join(fx.main, ".git", "info", "exclude");
    writeFileSync(
      exclude,
      readFileSync(exclude, "utf8").replace(".slice-reviews/\n", ""),
    );

    const r = runDispatcher(fx, ["--gates", "40"]);

    expect(r.code).toBe(1);
    expect(r.out).toContain("row 40");
    expect(r.out).not.toContain("whole output");
    expect(existsSync(logOf(fx))).toBe(false);
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });
});

describe("a green gate says what ran", () => {
  const SUITE = "echo '$ runner' >&2; echo one; echo '12 passed in 0.1s'; echo";
  /** #40 with one change, and these scripts as its gates. */
  const withGates = (scripts: string[], extra = {}) => {
    const fx = makeConsumer({ worktrees: [40], gate: ["true"], ...extra });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    setGates(fx, scripts);
    return fx;
  };
  const setGates = (fx: Consumer, scripts: string[]) => {
    const config = join(fx.main, "slice.config.ts");
    const gates = scripts.map(
      (s) => `exitCode(["bash", "-c", ${JSON.stringify(s)}])`,
    );
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /gates: \[.*\],/,
        () => `gates: [${gates.join(", ")}],`,
      ),
    );
  };
  const logOf = (fx: Consumer) =>
    join(fx.wt(40), ".slice-reviews", "last-gates-green.log");
  const SUITE_LINE =
    /^ {4}✓ `bash -c echo '\$ runner' >&2; .*` — \d+\.\ds: 12 passed in 0\.1s$/m;

  it("names the gates at the start, prints a line for each, and keeps the output", () => {
    const fx = withGates([SUITE, "true"]);
    const r = runDispatcher(fx, ["--gates", "40"]);

    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(
      /running 2 gate\(s\) for #40 \(1 files\): `bash -c echo .*`, `bash -c true` …/,
    );
    expect(r.out).toMatch(SUITE_LINE);
    expect(r.out).toMatch(/^ {4}✓ `bash -c true` — \d+\.\ds, no output$/m);
    expect(r.out).toContain(`  output of the green gates: ${logOf(fx)}\n`);
    // In the order it was written, stderr included, each gate under its name.
    expect(readFileSync(logOf(fx), "utf8")).toBe(
      `── \`bash -c ${SUITE}\`\n$ runner\none\n12 passed in 0.1s\n\n── \`bash -c true\`\n(no output)\n`,
    );
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("the next run overwrites it, and one with nothing to keep removes it", () => {
    const fx = withGates(["echo first"]);
    runDispatcher(fx, ["--gates", "40"]);
    setGates(fx, ["echo second"]);
    runDispatcher(fx, ["--gates", "40"]);
    const log = readFileSync(logOf(fx), "utf8");
    expect(log).toContain("second");
    expect(log).not.toContain("first");

    setGates(fx, ["true"]);
    const r = runDispatcher(fx, ["--gates", "40"]);
    expect(r.out).not.toContain("output of the green gates");
    expect(existsSync(logOf(fx))).toBe(false);
  });

  it("keeps the green gates' output beside a red one", () => {
    const fx = withGates(["echo fine", "echo boom; exit 1"]);
    const r = runDispatcher(fx, ["--gates", "40"]);

    expect(r.code).toBe(1);
    expect(r.out).toMatch(/✗ `bash -c echo boom; exit 1` — \d+\.\ds$/m);
    expect(r.out).toContain(`output of the green gates: ${logOf(fx)}`);
    expect(readFileSync(logOf(fx), "utf8")).toBe(
      "── `bash -c echo fine`\nfine\n",
    );
  });

  it("writes nothing where git does not ignore it", () => {
    const fx = withGates(["echo fine"]);
    const exclude = join(fx.main, ".git", "info", "exclude");
    writeFileSync(
      exclude,
      readFileSync(exclude, "utf8").replace(".slice-reviews/\n", ""),
    );
    const r = runDispatcher(fx, ["--gates", "40"]);

    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("output of the green gates");
    expect(existsSync(logOf(fx))).toBe(false);
  });

  it("prints the same lines at the land", () => {
    const fx = withGates([SUITE], { remote: true, agent: ["true"] });
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, [
      "--auto",
      "--once",
      "-y",
      "--no-review",
      "40",
    ]);

    expect(r.out).toMatch(SUITE_LINE);
    expect(r.out).toContain(
      `  output of the green gates: ${logOf(
        fx,
      )} (until the land removes the worktree)\n`,
    );
    expect(r.out).toContain("landing #40");
    expect(git(fx.main, "log", "--format=%s", "-1")).toBe("feat: a");
  });
});

describe("--gates --keep-going", () => {
  const FIRST =
    'echo FIRST-RED; for i in $(seq 40); do echo "row $i"; done; exit 1';
  const SECOND = "echo SECOND-RED; exit 1";
  /** A consumer whose two gates are both red, the first with a long output. */
  const twoRed = (first = FIRST) => {
    const fx = makeConsumer({ worktrees: [40], gate: ["true"] });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    const config = join(fx.main, "slice.config.ts");
    const gate = (script: string) =>
      `exitCode(["bash", "-c", ${JSON.stringify(script)}])`;
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /gates: \[.*\],/,
        `gates: [${gate(first)}, ${gate(SECOND)}],`,
      ),
    );
    return fx;
  };
  const logOf = (fx: Consumer) =>
    join(fx.wt(40), ".slice-reviews", "last-gate.log");

  it("stops at the first red gate without it", () => {
    const fx = twoRed();
    const r = runDispatcher(fx, ["--gates", "40"]);

    expect(r.code).toBe(1);
    // Named in the start line, and not run.
    expect(r.out).toContain("running 2 gate(s) for #40");
    expect(r.out).not.toContain("✗ `bash -c echo SECOND-RED");
    expect(r.out).not.toMatch(/^ *SECOND-RED$/m);
    expect(readFileSync(logOf(fx), "utf8")).not.toContain("SECOND-RED");
  });

  it("reports every red gate, and the tree stays clean", () => {
    const fx = twoRed();
    const r = runDispatcher(fx, ["--gates", "--keep-going", "40"]);

    expect(r.code).toBe(1);
    expect(r.out).toContain("SECOND-RED");
    expect(r.out).toMatch(/✗ `bash -c echo FIRST-RED.*` failed/);
    expect(r.out).toContain("✗ `bash -c echo SECOND-RED; exit 1` failed");
    expect(r.out).toContain("✗ #40 not landed — 2 gates are red");
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("keeps each red gate's output under its name", () => {
    const fx = twoRed();
    const r = runDispatcher(fx, ["--gates", "--keep-going", "40"]);

    expect(r.out).toContain(`whole output: ${logOf(fx)}`);
    const log = readFileSync(logOf(fx), "utf8");
    expect(log).toMatch(/`bash -c echo FIRST-RED.*`\n/);
    expect(log).toContain("FIRST-RED\n");
    expect(log).toContain("`bash -c echo SECOND-RED; exit 1`\n");
    expect(log).toContain("SECOND-RED\n");
  });

  it("writes no file when every red gate was shown whole", () => {
    const fx = twoRed("echo SHORT-RED; exit 1");
    const r = runDispatcher(fx, ["--gates", "--keep-going", "40"]);

    expect(r.code).toBe(1);
    expect(r.out).toContain("SHORT-RED");
    expect(r.out).toContain("SECOND-RED");
    expect(r.out).not.toContain("whole output");
    expect(existsSync(logOf(fx))).toBe(false);
  });

  it("is what `azelf gates` passes on, and a flag it does not know is still refused", () => {
    const fx = twoRed();
    const verb = (...args: string[]) =>
      spawnSync("bun", [join(AZELF, "bin", "azelf.ts"), "gates", ...args], {
        cwd: fx.main,
        encoding: "utf8",
        env: { ...process.env, SLICE_REPO_ROOT: fx.main },
      });

    const r = verb("40", "--keep-going");
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("2 gates are red");

    expect(verb("--keep-going", "40").stdout).toContain("2 gates are red");
    expect(verb("40", "--bogus").stdout).not.toContain("gate(s) for #40");
    expect(verb("40", "41").stdout).not.toContain("gate(s) for #40");
  });

  it("is what the skill's slice-gates.sh passes on, from inside the worktree", () => {
    const fx = twoRed();
    const r = spawnSync(
      "bash",
      [join(AZELF, "scripts", "slice-gates.sh"), "--keep-going"],
      {
        cwd: fx.wt(40),
        encoding: "utf8",
        env: { ...process.env, SLICE_REPO_ROOT: fx.main },
      },
    );

    expect(r.status).toBe(1);
    expect(r.stdout).toContain("2 gates are red");
  });
});

/**
 * Two dispatchers on one repo: each gates one slice at a time already, and
 * the gate lock stops the second one's gates running on top of the first's.
 */
describe("the gate lock", () => {
  it("waits for another run's gates, naming them, then runs its own", async () => {
    c = makeConsumer({ worktrees: [40], gate: ["true"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    const lock = join(c.main, ".git", "azelf-gates.lock");
    const go = join(c.root, "go");
    // Another dispatcher, as far as the lock can tell: a live process that
    // holds it for #31 until the test says go.
    const other = startScript(
      c.main,
      `bun ${join(AZELF, "scripts", "slice-lock.ts")} acquire ${lock} --pid $$ --label '#31'
echo held
while [ ! -f ${go} ]; do sleep 0.1; done
bun ${join(AZELF, "scripts", "slice-lock.ts")} release ${lock} --pid $$`,
    );
    try {
      await other.until("held");
      d = startDispatcher(c, ["--gates", "40"]);
      await d.until(
        `waiting for #31's gates (another dispatcher, pid ${other.pid})`,
      );
      expect(d.output()).not.toContain("passes every gate");

      writeFileSync(go, "");
      expect(await d.exited).toBe(0);
      expect(d.output()).toContain("✓ #40 passes every gate");
      expect(existsSync(lock)).toBe(false);
    } finally {
      writeFileSync(go, "");
      await other.stop();
    }
  });
});

/**
 * A gate with `retries` that fails once and then passes lands the slice,
 * warns on the spot, and is named again when the run ends.
 */
describe("a gate that passes on a retry", () => {
  // Fails the first time it runs in this consumer, passes after. The flag
  // file is outside the worktree, which a gate must not write to.
  const FLAKY = [
    "bash",
    "-c",
    "[ -f ../flaked ] || { touch ../flaked; exit 1; }",
  ];

  it("lands, and the end of the run lists it", () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      gate: FLAKY,
      gateRetries: 1,
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(
      `⚠ \`${FLAKY.join(
        " ",
      )}\` failed, then passed on retry 1 — flaky under load`,
    );
    expect(r.out).toContain("landing #40");
    expect(r.code).toBe(0);
    expect(r.out).toContain("── landed on a retried gate (1)");
    expect(r.out).toContain(`#40  \`${FLAKY.join(" ")}\` passed on retry 1`);
  });

  it("parks it without the retry", () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      gate: FLAKY,
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain("the gates are red");
    expect(r.out).not.toContain("landing #40");
    expect(r.out).not.toContain("landed on a retried gate");
  });
});

/**
 * A gate with `when` runs only for a slice that touches one of its paths. The
 * gate here always fails, so a land proves it was skipped and a park that it
 * ran.
 */
describe("a gate scoped by path", () => {
  const scoped = (file: string, review?: string[]): Consumer => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      gate: ["false"],
      gateWhen: ["ios/**"],
      review,
    });
    mkdirSync(join(fx.wt(40), "ios", "App"), { recursive: true });
    commitIn(fx.wt(40), file, "x\n", "feat: x");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return fx;
  };

  it("runs for a slice that touches its paths, and a red one parks it", () => {
    c = scoped("ios/App/x.swift");
    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain("running 1 gate(s) for #40");
    expect(r.out).not.toContain("skipped `false`");
    expect(r.out).toContain("the gates are red");
    expect(r.out).not.toContain("landing #40");
  });

  it("is skipped, and said to be, for a slice that touches none of them", () => {
    c = scoped("a.txt");
    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(
      "  skipped `false` — #40 touches none of ios/**\n  running 0 gate(s) for #40",
    );
    expect(r.out).toContain("landing #40");
    expect(git(c.main, "log", "--format=%s", "-1")).toBe("feat: x");
  });

  it("azelf run --gates prints the same line", () => {
    c = scoped("a.txt");
    const r = runDispatcher(c, ["--gates", "40"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain("skipped `false` — #40 touches none of ios/**");
    expect(r.out).toContain("✓ #40 passes every gate");
  });

  it("prints what a gate says while it runs, under the gate count", () => {
    c = scoped("a.txt");
    const config = join(c.main, "slice.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /gates: \[.*\],/,
        `gates: [{ name: "slow", run: (ctx) => { ctx.log?.("still waiting"); return { ok: true }; } }],`,
      ),
    );
    const r = runDispatcher(c, ["--gates", "40"]);

    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "  running 1 gate(s) for #40 (1 files): `slow` …\n    still waiting\n    ✓ `slow` — 0.0s\n",
    );
  });

  it("tells the reviews it was skipped, not that it passed", () => {
    c = scoped("a.txt", [
      "bash",
      "-c",
      `${RECORD_PROMPT}; echo "VERDICT: PASS"`,
      "reviewer",
    ]);
    const r = runDispatcher(c, ["--review", "-y", "--interval", "1", "40"]);
    expect(r.out).toContain("landing #40");

    const prompts = readFileSync(join(c.root, "prompts"), "utf8").split(
      "\n=====\n",
    );
    const said =
      "No gate ran on this diff. Not run, because the diff touches none of the paths they judge: `false` (ios/**). Do not run tests";
    expect(prompts.find((p) => p.includes("faithfully implement"))).toContain(
      said,
    );
    expect(prompts.find((p) => p.includes("coding standards"))).toContain(said);
    expect(prompts.join("")).not.toContain("The gates (`false`) ran");
  });

  it("the config refuses an empty when, and a bare string", async () => {
    for (const gateWhen of [[], "ios/**"]) {
      c = makeConsumer({ gate: ["true"], gateWhen });
      const r = runDispatcher(c, ["--plan"]);

      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        'gates[0] (`true`): when must be a non-empty array of path patterns, like ["ios/**"]',
      );
      await endConsumer(c);
    }
  });
});

/**
 * `azelf gates`, and its shim `./scripts/slice-gates.sh`: the landing gates on
 * the worktree a session is in, before it declares itself done. No land, no
 * lock, and a gate that judges the pushed commit is skipped and said to be.
 */
describe("azelf gates — the gates from inside the worktree", () => {
  /** #40 with one change, a local gate, and a land-only gate that is always red. */
  const withGates = (local: string[]): Consumer => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      gate: local,
    });
    const config = join(fx.main, "slice.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /gates: \[(.*)\],/,
        `gates: [$1, { name: "CI: Tests", landOnly: true, run: () => ({ ok: false, why: "CI ran where nothing was pushed" }) }],`,
      ),
    );
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    return fx;
  };

  it("runs the local gates on the worktree it is in, skips the land-only one, and exits 0", () => {
    c = withGates(["bash", "-c", "touch ../gate-ran"]);
    const r = shResult(c.wt(40), "./scripts/slice-gates.sh");

    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(
      "  skipped `CI: Tests` — it judges the pushed commit, and runs at the land\n  running 1 gate(s) for #40 (1 files): `bash -c touch ../gate-ran` …\n",
    );
    expect(r.out).toContain("✓ #40 passes every gate");
    expect(r.out).not.toContain("CI ran");
    expect(existsSync(join(c.root, "gate-ran"))).toBe(true);
    // Nothing landed, nothing closed.
    expect(git(c.main, "log", "--format=%s", "-1")).toBe("init");
    expect(existsSync(c.closeFile)).toBe(false);
  });

  it("exits 1 when a local gate is red, naming it", () => {
    c = withGates(["bash", "-c", "echo boom >&2; exit 1"]);
    const r = shResult(c.wt(40), "./scripts/slice-gates.sh");

    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "✗ #40 not landed — `bash -c echo boom >&2; exit 1` failed",
    );
    expect(r.out).not.toContain("passes every gate");
  });

  it("does not wait for the gate lock another run holds", async () => {
    c = withGates(["true"]);
    const lock = join(c.main, ".git", "azelf-gates.lock");
    const go = join(c.root, "go");
    const other = startScript(
      c.main,
      `bun ${join(AZELF, "scripts", "slice-lock.ts")} acquire ${lock} --pid $$ --label '#31'
echo held
while [ ! -f ${go} ]; do sleep 0.1; done
bun ${join(AZELF, "scripts", "slice-lock.ts")} release ${lock} --pid $$`,
    );
    try {
      await other.until("held");
      const r = shResult(c.wt(40), "./scripts/slice-gates.sh");
      expect(r.code, r.out).toBe(0);
      expect(r.out).not.toContain("waiting for");
      expect(r.out).toContain("✓ #40 passes every gate");
      // The holder's lock is still its own.
      expect(existsSync(lock)).toBe(true);
    } finally {
      writeFileSync(go, "");
      await other.stop();
    }
  });

  it("needs a ticket from the main checkout, and says why", () => {
    c = withGates(["true"]);
    const r = shResult(c.main, "./scripts/slice-gates.sh");

    expect(r.code).toBe(64);
    expect(r.out).toContain(
      "--gates needs a ticket id, or a slice worktree to run from — `main` is not a slice branch (branchPattern is ticket/{n})",
    );
  });

  it("takes one ticket through the binary, and no flags", () => {
    c = withGates(["true"]);
    const azelf = (...args: string[]) =>
      spawnSync("bun", [join(AZELF, "bin", "azelf.ts"), "gates", ...args], {
        cwd: c?.main,
        encoding: "utf8",
      });

    const ok = azelf("40");
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(ok.stdout).toContain("✓ #40 passes every gate");

    const flag = azelf("40", "--no-review");
    expect(flag.status).toBe(2);
    expect(flag.stderr).toContain("azelf gates [<ticket>]");

    const missing = azelf("41");
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("✗ #41: no worktree at");
  });
});

/**
 * `azelf on-base`: one command at the slice's merge base, without its changes,
 * in a throwaway checkout installed like a prep, the result in
 * `.slice-baseline`. consumer-b's Backend #240 built that checkout by hand for
 * a suite baseline.
 */
describe("azelf on-base — a command on the slice's base", () => {
  /**
   * #40 adds mine.txt; the base has base.txt. The install touches
   * installed-here, and provisionCopy brings .env.local from the main checkout.
   */
  const slice = (install = "touch installed-here", limit = "") => {
    const fx = makeConsumer({
      worktrees: [40],
      configExtra: `provisionCopy: [".env.local"],\n  install: ${JSON.stringify(
        ["bash", "-c", install],
      )}, ${limit}`,
    });
    c = fx;
    writeFileSync(join(fx.main, ".env.local"), "LOCAL\n");
    commitIn(fx.main, "base.txt", "base\n", "chore: base");
    git(fx.wt(40), "rebase", "-q", "main");
    commitIn(fx.wt(40), "mine.txt", "mine\n", "feat: mine");
    return fx;
  };
  const gone = (fx: Consumer) => {
    expect(existsSync(`${fx.wt(40)}-on-base`)).toBe(false);
    expect(git(fx.main, "worktree", "list")).not.toContain("on-base");
  };
  const baseline = (fx: Consumer) =>
    readFileSync(join(fx.wt(40), ".slice-baseline"), "utf8");
  const PROBE =
    "test ! -e mine.txt && test -f base.txt && test -f installed-here && test -f .env.local && git rev-parse HEAD > ../probe-at && echo BASE-OUTPUT";

  it("runs the command at the merge base, without the slice's change, and writes .slice-baseline", () => {
    const fx = slice();
    const at = git(fx.main, "rev-parse", "main");

    const r = shResult(
      fx.wt(40),
      `./scripts/slice-on-base.sh -- bash -c ${JSON.stringify(PROBE)}`,
    );

    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`  base ${at.slice(0, 12)}\n`);
    expect(r.out).toContain("BASE-OUTPUT");
    expect(readFileSync(join(fx.root, "probe-at"), "utf8").trim()).toBe(at);
    expect(r.out).toContain(`✓ on the base (${at.slice(0, 12)}): exit 0`);
    const b = baseline(fx);
    expect(b).toContain(`base: ${at}\n`);
    expect(b).toContain(`command: bash -c ${PROBE}\n`);
    expect(b).toContain("exit: 0\n");
    expect(b).toContain("BASE-OUTPUT");
    gone(fx);
    // Ignored, so the baseline does not make the slice dirty.
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("");
  });

  it("exits with the command's code, and removes the checkout after a failure too", () => {
    const fx = slice();
    // A checkout a crashed run left behind is in the way.
    git(fx.main, "worktree", "add", "-q", "--detach", `${fx.wt(40)}-on-base`);

    const r = shResult(
      fx.wt(40),
      "./scripts/slice-on-base.sh -- bash -c 'echo RED; exit 3'",
    );

    expect(r.code, r.out).toBe(3);
    expect(r.out).toContain("✗ on the base");
    expect(baseline(fx)).toContain("exit: 3\n");
    expect(baseline(fx)).toContain("RED");
    gone(fx);
  });

  it("stops an install that hangs at the limit, says so, and does not run the command", () => {
    const fx = slice("sleep 600 & wait", "installTimeoutMinutes: 0.02,");

    const r = shResult(
      fx.wt(40),
      "./scripts/slice-on-base.sh -- touch ../command-ran",
    );

    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(
      "✗ the install was stopped there (bash -c sleep 600 & wait): still running after 0.02 minutes (installTimeoutMinutes)",
    );
    expect(existsSync(join(fx.root, "command-ran"))).toBe(false);
    expect(existsSync(join(fx.wt(40), ".slice-baseline"))).toBe(false);
    gone(fx);
  });

  it("says how far the base branch has moved past the slice's base", () => {
    const fx = slice();
    commitIn(fx.main, "later.txt", "later\n", "chore: later");

    const r = shResult(fx.wt(40), "./scripts/slice-on-base.sh -- true");

    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(
      "(main is 1 commit(s) ahead — rebase first for the land's baseline)",
    );
    expect(baseline(fx)).toContain("main was 1 commit(s) ahead of this base");
  });

  it("runs by ticket from the main checkout through azelf on-base, and passes the command's flags through", () => {
    const fx = slice();
    const r = shResult(
      fx.main,
      "./scripts/azelf on-base 40 -- bash -c 'test ! -e mine.txt' -x",
    );
    expect(r.code, r.out).toBe(0);
    expect(baseline(fx)).toContain("command: bash -c test ! -e mine.txt -x\n");
    gone(fx);
  });

  it("is a usage error without a command", () => {
    const fx = slice();
    expect(shResult(fx.main, "./scripts/azelf on-base 40").code).toBe(2);
    expect(shResult(fx.wt(40), "./scripts/slice-on-base.sh").code).toBe(64);
    gone(fx);
  });

  it("removes the checkout when it is stopped", async () => {
    const fx = slice();
    const p = spawn(
      join(fx.wt(40), "scripts", "slice-on-base.sh"),
      ["--", "sleep", "30"],
      {
        cwd: fx.wt(40),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    ownedBy(fx, p);
    p.stdout.on("data", (b) => {
      out += b;
    });
    const exited = new Promise<number | null>((r) => p.on("exit", r));
    while (!out.includes("running in")) {
      await new Promise((r) => setTimeout(r, 50));
    }
    p.kill("SIGTERM");

    expect(await exited).toBe(143);
    gone(fx);
    expect(baseline(fx)).toContain("exit: 143\n");
  });
});
