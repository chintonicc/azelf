import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS, WAIT_POLLS } from "../limits";
import {
  type Consumer,
  type Dispatcher,
  commitIn,
  git,
  makeConsumer,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import { RECORD_PROMPT, endAfterEach } from "./runFixture";

/**
 * The reviews at a land and after the last one: what they are told, and what
 * the run makes of the answer.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * The spec reviewer is text in, text out: it cannot fetch the parent spec, so
 * the dispatcher pastes it. The fake reviewer writes every prompt it is given
 * next to the worktree.
 */
describe("the spec review and the parent spec", () => {
  const RECORD = [
    "bash",
    "-c",
    `${RECORD_PROMPT}; echo "VERDICT: PASS"`,
    "reviewer",
  ];
  const specPrompt = (fx: Consumer) =>
    readFileSync(join(fx.root, "prompts"), "utf8")
      .split("\n=====\n")
      .find((p) => p.includes("faithfully implement the spec")) ?? "";
  const reviewed = (body: string) => {
    const fx = makeConsumer({ worktrees: [40], remote: true, review: RECORD });
    c = fx;
    fx.setTicket("40", { title: "Filter pills", body });
    fx.setTicket("17", {
      title: "Spec: the feed",
      body: "Pills are single-select. PARENT-DECISION",
      ready: false,
    });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, ["--review", "-y", "--interval", "1", "40"]);
    expect(r.out).toContain("landing #40");
    return { fx, r };
  };

  it("pastes the parent a ticket names, and says the parent decides", () => {
    const { fx } = reviewed("Build the pills.\n\n## Parent\n\n#17\n");
    const prompt = specPrompt(fx);
    expect(prompt).toContain(
      "PARENT SPEC:\n#17 — Spec: the feed\n\nPills are single-select. PARENT-DECISION",
    );
    expect(prompt).toContain('"ticket and parent disagree"');
    expect(prompt.indexOf("PARENT SPEC:")).toBeGreaterThan(
      prompt.indexOf("SPEC:\n#40 — Filter pills"),
    );
  });

  it("leaves the prompt as it was for a ticket with no parent", () => {
    const { fx } = reviewed("Build the pills.");
    const prompt = specPrompt(fx);
    expect(prompt).toContain("SPEC:\n#40 — Filter pills");
    expect(prompt).not.toContain("PARENT");
    expect(prompt).not.toContain("parent");
  });

  /**
   * `reviewReadDirs`: the spec reviewer is told where else to look, and the
   * agent is given the directories (fixture.ts passes them after the prompt;
   * sliceAgent.test.ts has claude's flag). The standards review is about this
   * repo and is told nothing.
   */
  it("names the directories the reviewer may read beyond the worktree", () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      review: [
        "bash",
        "-c",
        `${RECORD_PROMPT}; shift; printf "%s\\n" "$@" >> ../dirs; echo "VERDICT: PASS"`,
        "reviewer",
      ],
      configExtra: 'reviewReadDirs: ["../extra"],',
    });
    c = fx;
    mkdirSync(join(fx.root, "extra"));
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, ["--review", "-y", "--interval", "1", "40"]);
    expect(r.out).toContain("landing #40");

    expect(specPrompt(fx)).toContain(
      "You may also read these directories outside the worktree, where this repo's tickets place facts the repo does not hold (another repo's fields, a spec folder): ",
    );
    expect(specPrompt(fx)).toContain(
      "/extra. What you find there counts as checked.",
    );
    const standards = readFileSync(join(fx.root, "prompts"), "utf8")
      .split("\n=====\n")
      .find((p) => p.includes("coding standards"));
    expect(standards).not.toContain("You may also read");
    expect(readFileSync(join(fx.root, "dirs"), "utf8")).toMatch(/\/extra\n/);
  });

  describe("a read dir is only as fresh as its last run", () => {
    /** A review that logs its prompt, its directories and what it found there. */
    const LOG_REVIEW = [
      "bash",
      "-c",
      `${RECORD_PROMPT}
case "$1" in *"coding standards"*) axis=standards ;; *) axis=spec ;; esac
shift
echo "$axis $#" >> ../dir-counts
for d in "$@"; do
  printf "%s\\n" "$d" >> ../dirs
  [[ -f "$d/new.txt" ]] && echo found >> ../found
done
echo "VERDICT: PASS"`,
      "reviewer",
    ];

    /** A consumer whose read dir `../frontend` is a clone of a bare origin. */
    const withClone = () => {
      const fx = makeConsumer({
        worktrees: [40],
        remote: true,
        review: LOG_REVIEW,
        configExtra: 'reviewReadDirs: ["../frontend"],',
      });
      c = fx;
      const origin = join(fx.root, "frontend.git");
      const seed = join(fx.root, "frontend-seed");
      git(fx.root, "init", "-q", "--bare", "-b", "main", origin);
      git(fx.root, "clone", "-q", origin, seed);
      commitIn(seed, "old.txt", "old\n", "old");
      git(seed, "push", "-q", "origin", "HEAD:main");
      git(fx.root, "clone", "-q", origin, join(fx.root, "frontend"));
      commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
      sh(fx.wt(40), "./scripts/slice-done.sh");
      return { fx, seed, origin };
    };
    const dirsOf = (fx: Consumer) =>
      readFileSync(join(fx.root, "dirs"), "utf8").trim().split("\n");
    const land = (fx: Consumer) =>
      runDispatcher(fx, ["--review", "-y", "--interval", "1", "40"]);

    it("one behind origin reaches the agent as an export of origin's head, removed at the end", () => {
      const { fx, seed } = withClone();
      commitIn(seed, "new.txt", "new\n", "new");
      git(seed, "push", "-q", "origin", "HEAD:main");
      const originHead = git(seed, "rev-parse", "HEAD");

      const r = land(fx);
      expect(r.out).toContain("landing #40");

      const [dir] = dirsOf(fx);
      expect(dir).toMatch(
        new RegExp(`azelf-read-\\d+/frontend-${originHead.slice(0, 12)}$`),
      );
      // It had the file the checkout lacks, when the reviewer read it.
      expect(readFileSync(join(fx.root, "found"), "utf8")).toBe("found\n");
      expect(specPrompt(fx)).toContain(
        `${dir} is origin's head (${originHead.slice(0, 12)})`,
      );
      expect(r.out).toContain(`read dir: ${dir} is origin's head`);
      // The checkout did not move, and the export is gone.
      expect(existsSync(join(fx.root, "frontend", "new.txt"))).toBe(false);
      expect(existsSync(dir as string)).toBe(false);
    });

    it("one level with origin reaches the agent as itself", () => {
      const { fx } = withClone();
      expect(land(fx).out).toContain("landing #40");

      expect(dirsOf(fx)).toEqual([join(fx.root, "frontend")]);
      expect(specPrompt(fx)).toMatch(
        /\/frontend has origin's head \([0-9a-f]{12}\)\./,
      );
    });

    it("one that cannot be fetched is used as it is, and the prompt says it may be behind", () => {
      const { fx, origin } = withClone();
      rmSync(origin, { recursive: true, force: true });
      expect(land(fx).out).toContain("landing #40");

      expect(dirsOf(fx)).toEqual([join(fx.root, "frontend")]);
      expect(specPrompt(fx)).toContain(
        "/frontend may be behind origin (the fetch failed)",
      );
    });

    it("the standards review gets no directories, and is told of none", () => {
      const { fx } = withClone();
      expect(land(fx).out).toContain("landing #40");
      expect(
        readFileSync(join(fx.root, "dir-counts"), "utf8")
          .trim()
          .split("\n")
          .sort(),
      ).toEqual(["spec 1", "standards 0"]);
    });
  });

  it("the spec review is told of .slice-refs.md only when the worktree has it", () => {
    const review = [
      "bash",
      "-c",
      `${RECORD_PROMPT}; echo "VERDICT: PASS"`,
      "reviewer",
    ];
    const SENTENCE =
      "The tickets and comments this ticket names are in .slice-refs.md in the worktree";
    const reviewed = (withFile: boolean) => {
      const fx = makeConsumer({ worktrees: [40], remote: true, review });
      c = fx;
      commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
      if (withFile) writeFileSync(join(fx.wt(40), ".slice-refs.md"), "refs\n");
      sh(fx.wt(40), "./scripts/slice-done.sh");
      runDispatcher(fx, ["--review", "-y", "--interval", "1", "40"]);
      return specPrompt(fx);
    };
    expect(reviewed(true)).toContain(SENTENCE);
    expect(reviewed(false)).not.toContain(SENTENCE);
  });

  it("the config refuses a directory that is not there", () => {
    c = makeConsumer({ configExtra: 'reviewReadDirs: ["../nope"],' });
    const r = runDispatcher(c, ["--plan"]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("reviewReadDirs[0] (../nope) is not a directory: ");
  });

  it("says so in the report when the parent cannot be read", () => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      review: RECORD,
      // A tracker that cannot read #17, as for a ticket in another repository.
      configExtra:
        'tracker: { ...tracker, get: (id) => { if (id === "17") throw new Error("no such ticket"); return tracker.get(id); } },',
    });
    c = fx;
    fx.setTicket("40", { body: "Build.\n\n## Parent\n\n#17\n" });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, ["--review", "-y", "--interval", "1", "40"]);
    expect(r.out).toContain(
      "(the parent spec #17 could not be read — reviewed against the ticket alone)",
    );
    expect(r.out).toContain(
      "  spec review: PASS — 1 thing it could not check:\n    - the parent spec #17 could not be read — reviewed against the ticket alone\n",
    );
    expect(specPrompt(fx)).not.toContain("PARENT SPEC");
    expect(r.out).toContain("landing #40");
  });

  /** #40 under a parent whose body is `size` characters and ends in END. */
  const withParent = (size: number, opts: { file: boolean }) => {
    const fx = makeConsumer({ worktrees: [40], remote: true, review: RECORD });
    c = fx;
    fx.setTicket("40", {
      title: "Filter pills",
      body: "Build.\n\n## Parent\n\n#17\n",
    });
    fx.setTicket("17", {
      title: "Spec: the feed",
      body: `${"x".repeat(size - 3)}END`,
      ready: false,
    });
    if (opts.file) {
      writeFileSync(join(fx.wt(40), ".slice-parent.md"), "the whole parent\n");
    }
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, ["--review", "-y", "--interval", "1", "40"]);
    expect(r.out).toContain("landing #40");
    return { fx, r };
  };

  // consumer-a's parent was 22 912 characters, and the old budget of 20 000
  // cut its last section off.
  it("pastes a 30 000-character parent whole", () => {
    const { fx } = withParent(30_000, { file: false });
    expect(specPrompt(fx)).toContain("xEND");
    expect(specPrompt(fx)).not.toContain("truncated");
  });

  it("cuts a longer one, and points at .slice-parent.md when the worktree has it", () => {
    const { fx, r } = withParent(70_000, { file: true });
    const prompt = specPrompt(fx);
    expect(prompt).not.toContain("xEND");
    expect(prompt).toMatch(
      /\[parent spec truncated to 60000 of \d+ chars — the whole text is in \.slice-parent\.md in your working directory; read it there\]/,
    );
    // The reviewer can read the rest, so the cut is nothing it missed.
    expect(r.out).toContain("  spec review: PASS\n");
  });

  it("says in the run log what was cut when there is no file to point at", () => {
    const { fx, r } = withParent(70_000, { file: false });
    expect(specPrompt(fx)).toMatch(
      /\[parent spec truncated to 60000 of \d+ chars\]\n/,
    );
    expect(r.out).toContain(
      "  spec review: PASS — 1 thing it could not check:",
    );
    expect(r.out).toMatch(
      /\n {4}- the parent spec #17 was cut to 60000 of \d+ chars, and the worktree has no \.slice-parent\.md — reviewed against the first part\n/,
    );
  });
});

/**
 * A prompt goes to the agent as an argument, and an argument cannot hold a
 * NUL: spawnSync throws on one. On consumer-a a diff carried four, and the
 * throw took the whole run down from inside the spec review.
 */
describe("a review that cannot run", () => {
  const RECORD = [
    "bash",
    "-c",
    `${RECORD_PROMPT}; echo "VERDICT: PASS"`,
    "reviewer",
  ];

  it("writes a NUL in the diff as \\0, and lands", () => {
    const fx = makeConsumer({ worktrees: [40], remote: true, review: RECORD });
    c = fx;
    // The attribute makes git diff the file as text, raw NUL and all.
    commitIn(fx.wt(40), ".gitattributes", "keys.txt diff\n", "chore: attrs");
    commitIn(fx.wt(40), "keys.txt", "id\0name\n", "feat: keys");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, ["--review", "-y", "--once", "40"]);
    expect(r.out).toContain("landing #40");
    expect(r.code).toBe(0);
    const prompts = readFileSync(join(fx.root, "prompts"), "utf8");
    expect(prompts).toContain("+id\\0name");
    expect(prompts).not.toContain("\0");
  });

  const parked = (review: string[]) => {
    const fx = makeConsumer({ worktrees: [40], remote: true, review });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return runDispatcher(fx, ["--auto", "--once", "-y", "40"]);
  };

  it("parks a slice whose reviewer cannot be spawned, and the run ends normally", () => {
    // The prompt is made safe; an argument of the reviewer's own is not.
    const r = parked(["bash", "-c", "echo 'VERDICT: PASS'", "rev\0iewer"]);
    expect(r.out).toContain(
      "  spec review: did not run — ERR_INVALID_ARG_VALUE: The argument",
    );
    expect(r.out).toMatch(
      /#40 not landed — the spec review could not run — ERR_INVALID_ARG_VALUE: .*\. Retry it once the reviewer can run \(azelf retry 40\), or land it without the review: \.\/scripts\/slice-land\.sh 40\./,
    );
    expect(r.out).toContain(
      "the spec review could not run — ERR_INVALID_ARG_VALUE",
    );
    expect(r.out).not.toContain("says BLOCK");
    expect(r.out).not.toContain("TypeError");
    expect(r.code).toBe(1);
  });

  it("names a reviewer binary that does not exist", () => {
    const r = parked(["azelf-no-such-reviewer"]);
    expect(r.out).toContain("the spec review could not run — ENOENT");
    expect(r.code).toBe(1);
  });
});

/**
 * Both reviews run after the gates, and on consumer-a the spec review still
 * tried to run the tests, was refused, and called them unconfirmed in a PASS.
 */
describe("what the spec review is told, and what it says it could not check", () => {
  const land = (opts: Parameters<typeof makeConsumer>[0]) => {
    const fx = makeConsumer({ worktrees: [40], remote: true, ...opts });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, ["--review", "-y", "--interval", "1", "40"]);
    expect(r.out).toContain("landing #40");
    return { fx, r };
  };

  it("names the gates that passed to both reviews, and tells them to run nothing", () => {
    const { fx } = land({
      gate: ["true"],
      review: [
        "bash",
        "-c",
        `${RECORD_PROMPT}; echo "VERDICT: PASS"`,
        "reviewer",
      ],
    });
    const prompts = readFileSync(join(fx.root, "prompts"), "utf8").split(
      "\n=====\n",
    );
    const said =
      "The gates (`true`) ran on this exact diff, rebased onto main, and passed. Do not run tests, builds, git or gh";
    expect(prompts.find((p) => p.includes("faithfully implement"))).toContain(
      said,
    );
    const standards = prompts.find((p) => p.includes("coding standards")) ?? "";
    expect(standards).toContain(said);
    expect(standards).not.toContain("biome, tsc, vitest");
  });

  it("lists the review's UNVERIFIED lines under its verdict, and still lands", () => {
    const { r } = land({
      review: [
        "bash",
        "-c",
        "printf '%s\\n' 'Looks right.' 'UNVERIFIED: the rejected alternatives (cut off)' '**UNVERIFIED:** the swipe, on a device' 'VERDICT: PASS'",
        "reviewer",
      ],
    });
    expect(r.out).toContain(
      "  spec review: PASS — 2 things it could not check:\n    - the rejected alternatives (cut off)\n    - the swipe, on a device\n",
    );
  });

  it("prints the verdict alone when there is nothing it could not check", () => {
    const { r } = land({
      review: ["bash", "-c", "echo 'VERDICT: PASS'", "reviewer"],
    });
    expect(r.out).toContain("  spec review: PASS\n");
    expect(r.out).not.toContain("could not check");
  });
});

/**
 * The two axes run together. Each review waits to see the other start, so run
 * one after the other, neither would, and the answers say which it was.
 */
describe("the two review axes", () => {
  const axisReview = (spec: string, standards: string) => [
    "bash",
    "-c",
    `case "$1" in *"coding standards"*) me=standards other=spec ;; *) me=spec other=standards ;; esac
touch ../started-$me
for _ in $(seq ${WAIT_POLLS}); do [ -f ../started-$other ] && break; sleep 0.1; done
[ -f ../started-$other ] && echo saw >> ../saw-$me
case $me in spec) ${spec} ;; standards) ${standards} ;; esac`,
    "reviewer",
  ];
  const landed = (
    review: string[],
    args = ["--auto", "--once", "-y", "40"],
  ) => {
    const fx = makeConsumer({ worktrees: [40], remote: true, review });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, args);
    const report = () =>
      readFileSync(join(fx.main, ".slice-reviews", "ticket-40.md"), "utf8");
    return { fx, r, report };
  };

  it("run at once, and the report has spec, then standards", () => {
    const { fx, r, report } = landed(
      axisReview(
        'echo "SPEC-SAID"; echo "VERDICT: PASS"',
        'echo "STANDARDS-SAID"',
      ),
    );

    expect(existsSync(join(fx.root, "saw-spec"))).toBe(true);
    expect(existsSync(join(fx.root, "saw-standards"))).toBe(true);
    expect(r.out).toContain("spec review: PASS");
    expect(report()).toMatch(
      /### Spec\n\nSPEC-SAID\nVERDICT: PASS\n\n### Standards\n\nSTANDARDS-SAID/,
    );
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("standards failing leaves the spec's report, and it lands", () => {
    const { fx, report } = landed(
      axisReview('echo "SPEC-SAID"; echo "VERDICT: PASS"', "exit 1"),
    );

    expect(report()).toContain("SPEC-SAID");
    expect(report()).toContain("(standards review did not return — skipped)");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("the spec failing leaves the standards' report, and parks as a review that could not run", () => {
    const { fx, r, report } = landed(
      axisReview('echo "nobody home" >&2; exit 1', 'echo "STANDARDS-SAID"'),
    );

    expect(r.out).toContain(
      "#40 not landed — the spec review could not run — nobody home",
    );
    expect(report()).toContain("STANDARDS-SAID");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("init");
  });
});

/**
 * A review the Mac slept through was parked as one that failed, twice for one
 * slice on consumer-a, though nobody had judged it. The process that runs the
 * reviews is stopped here to stand in for the sleep; the fake reviewer's
 * parent is that process.
 */
describe("a review the Mac slept through", () => {
  const AGAIN = "running it again, once: spec …";
  /** The spec review runs `spec`, with its try in $n; standards just passes. */
  const start = (spec: string, env: Record<string, string>) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      review: [
        "bash",
        "-c",
        `case "$1" in *"coding standards"*) echo x >> ../standards-tries; echo fine; exit 0 ;; esac
echo x >> ../spec-tries
n=$(grep -c x ../spec-tries)
${spec}`,
        "reviewer",
      ],
    });
    c = fx;
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    d = startDispatcher(fx, ["--auto", "--once", "-y", "40"], { env });
    return { fx, d };
  };
  const tries = (fx: Consumer, axis: string) =>
    readFileSync(join(fx.root, `${axis}-tries`), "utf8").split("\n").length - 1;

  /** The first try's request is cut while the process above it is stopped. */
  const CUT =
    '[ $n = 1 ] && { echo $PPID > ../pid.tmp; mv ../pid.tmp ../pid; until [ -f ../go ]; do sleep 0.1; done; echo "Connection closed mid-response" >&2; exit 1; }';
  const sleepThrough = async (fx: Consumer) => {
    const file = join(fx.root, "pid");
    const end = Date.now() + WAIT_LIMIT_MS;
    while (!existsSync(file)) {
      if (Date.now() > end) throw new Error("the spec review never started");
      await new Promise((r) => setTimeout(r, 50));
    }
    const pid = Number(readFileSync(file, "utf8"));
    process.kill(pid, "SIGSTOP");
    writeFileSync(join(fx.root, "go"), "");
    await new Promise((r) => setTimeout(r, 2500));
    process.kill(pid, "SIGCONT");
  };

  it("is run again, says why, and lands on the second answer", async () => {
    const { fx, d } = start(`${CUT}\necho "VERDICT: PASS"`, {
      SLICE_SLEEP_GAP_SECONDS: "1",
    });
    await sleepThrough(fx);
    await d.exited;

    expect(d.output()).toMatch(
      /⚠ the spec review gave no answer \(Connection closed mid-response\), and this Mac was asleep, or this run was stopped, for about \d+ s while it ran\n/,
    );
    expect(d.output()).toContain(AGAIN);
    expect(d.output()).toContain("spec review: PASS");
    expect(tries(fx, "spec")).toBe(2);
    // It had its answer: only the one that was cut is asked again.
    expect(tries(fx, "standards")).toBe(1);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("parks the slice when the second try fails too", async () => {
    const { fx, d } = start(`${CUT}\necho "still nobody" >&2; exit 1`, {
      SLICE_SLEEP_GAP_SECONDS: "1",
    });
    await sleepThrough(fx);
    await d.exited;

    expect(d.output().split(AGAIN).length - 1).toBe(1);
    expect(tries(fx, "spec")).toBe(2);
    expect(d.output()).toContain(
      "#40 not landed — the spec review could not run — still nobody",
    );
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("init");
  });

  it("a timeout without a sleep is not run again", async () => {
    const { fx, d } = start("exec sleep 60", {
      SLICE_REVIEW_TIMEOUT_SECONDS: "2",
      // No busy machine makes this one.
      SLICE_SLEEP_GAP_SECONDS: "600",
    });
    await d.exited;

    expect(d.output()).toContain(
      "#40 not landed — the spec review could not run — timed out after 2 s",
    );
    expect(d.output()).not.toContain(AGAIN);
    expect(tries(fx, "spec")).toBe(1);
  });
});

/**
 * The plan-level review runs after everything has landed, so it cannot block.
 * Its count is the run's last line, and findings are exit 2: three waves on
 * consumer-a ended "plan complete", exit 0, with findings in a file.
 */
describe("the plan-level review's outcome", () => {
  /** Passes every spec review; answers the plan prompt with `plan`. */
  const reviewer = (plan: string) => [
    "bash",
    "-c",
    `case "$1" in *cross-cutting*) ${plan} ;; *) echo "VERDICT: PASS" ;; esac`,
    "reviewer",
  ];

  /** Two slices by default: the plan review needs a seam to read. */
  const landed = (
    plan: string,
    flags: string[] = [],
    slices: number[] = [40, 41],
  ) => {
    c = makeConsumer({
      worktrees: slices,
      remote: true,
      review: reviewer(plan),
    });
    for (const n of slices) {
      commitIn(c.wt(n), `f${n}.txt`, `${n}\n`, `feat: ${n}`);
      sh(c.wt(n), "./scripts/slice-done.sh");
    }
    const r = runDispatcher(c, [
      "--auto",
      "-y",
      "--interval",
      "1",
      ...flags,
      ...slices.map(String),
    ]);
    const log = git(c.main, "log", "--format=%s");
    for (const n of slices) expect(log).toContain(`feat: ${n}`);
    return { ...r, last: r.stdout.trimEnd().split("\n").pop() ?? "" };
  };

  it("exits 2 on findings, and ends on the count and the report", () => {
    const r = landed(
      'echo "**1.** one"; echo "**2.** two"; echo "FINDINGS: 2"',
    );
    expect(r.out).toContain("✓ every ticket closed — plan complete.");
    expect(r.code).toBe(2);
    expect(r.last).toMatch(
      /^ {2}plan review: 2 findings, all of it already landed → \S+\/\.slice-reviews\/plan-\S+\.md$/,
    );
  });

  it("exits 0 when there are none, and says so last", () => {
    const r = landed(
      'echo "No cross-cutting findings."; echo "**FINDINGS: 0**"',
    );
    expect(r.code).toBe(0);
    expect(r.last).toBe("  plan review: no cross-cutting findings.");
  });

  it("exits 2 when the review gives no count", () => {
    const r = landed('echo "Looks fine to me."');
    expect(r.code).toBe(2);
    expect(r.last).toMatch(
      /^ {2}plan review: no result — it did not return, or gave no count → \S+plan-\S+\.md$/,
    );
  });

  it("exits 2 when the review does not return", () => {
    const r = landed("exit 1");
    expect(r.code).toBe(2);
    expect(r.last).toContain("plan review: no result");
  });

  it("says nothing when review is off", () => {
    const r = landed('echo "FINDINGS: 2"', ["--no-review"]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("plan review:");
  });

  it("asks no agent when one slice landed, and says why", () => {
    const asked = join(
      tmpdir(),
      `azelf-plan-asked-${process.pid}-${Date.now()}`,
    );
    const r = landed(`touch ${asked}; echo "FINDINGS: 0"`, [], [40]);
    expect(existsSync(asked), "the reviewer was asked").toBe(false);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("── plan-level review");
    expect(r.last).toBe(
      "plan review: skipped — one slice landed in this run (#40), and its own review covered it.",
    );
  });
});

/**
 * A land refused because the base moved after the slice was rebased: on
 * consumer-a another run landed during #103's spec review, and the refusal
 * parked it until the base moved again, hours later. Here the fake reviewer
 * is that other run: during the spec review it commits to main, in the main
 * checkout next to the worktree, `moves` times in all.
 */
describe("a land overtaken during the review", () => {
  const racer = (file: string, moves: number) => [
    "bash",
    "-c",
    `case "$1" in *"faithfully implement"*)
  echo spec >> ../reviews
  n=$(cat ../moves 2>/dev/null | wc -l | tr -d ' ')
  if [ "$n" -lt ${moves} ]; then
    echo move >> ../moves
    cd ../repo && echo "move $n" >> ${file} && git add ${file} && git commit -qm "race: move $n"
  fi ;;
esac
echo "VERDICT: PASS"`,
    "reviewer",
  ];
  const lines = (fx: Consumer, name: string) =>
    existsSync(join(fx.root, name))
      ? readFileSync(join(fx.root, name), "utf8").trim().split("\n").length
      : 0;
  /** #40 changes the first line of shared.txt, which main has too. */
  const overtaken = (file: string, moves: number) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      gate: ["bash", "-c", "echo gate >> ../gates"],
      review: racer(file, moves),
    });
    c = fx;
    commitIn(fx.main, "shared.txt", "1\n2\n3\n4\n5\n6\n7\n", "base: shared");
    git(fx.main, "push", "-q", "origin", "main");
    git(fx.wt(40), "rebase", "-q", "main");
    commitIn(fx.wt(40), "shared.txt", "one\n2\n3\n4\n5\n6\n7\n", "feat: one");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(fx, ["--review", "-y", "--once", "40"]);
    return { fx, r };
  };
  const RACED =
    /#40: main moved while it was being gated and reviewed \(now [0-9a-f]{7}\) — rebasing again\n/g;

  it("rebases and gates it again, skips the review when the new commits miss its files, and lands it in the same round", () => {
    const { fx, r } = overtaken("other.txt", 1);
    expect(r.out).toContain("it has diverged");
    expect(r.out.match(RACED)).toHaveLength(1);
    expect(r.out).toContain(
      "  review skipped — the new commits on main touch none of #40's files\n",
    );
    expect(lines(fx, "gates")).toBe(2);
    expect(lines(fx, "reviews")).toBe(1);
    expect(r.out).not.toContain("parked");
    expect(r.code).toBe(0);
    expect(git(fx.main, "log", "--format=%s", "-3")).toBe(
      "feat: one\nrace: move 0\nbase: shared",
    );
    expect(readFileSync(fx.closeFile, "utf8")).toContain("40\n");
  });

  it("reviews it again when the new commits touch one of its files", () => {
    const { fx, r } = overtaken("shared.txt", 1);
    expect(r.out.match(RACED)).toHaveLength(1);
    expect(r.out).not.toContain("review skipped");
    expect(lines(fx, "gates")).toBe(2);
    expect(lines(fx, "reviews")).toBe(2);
    expect(r.code).toBe(0);
    expect(readFileSync(join(fx.main, "shared.txt"), "utf8")).toBe(
      "one\n2\n3\n4\n5\n6\n7\nmove 0\n",
    );
  });

  it("parks it as a land after two races", () => {
    const { fx, r } = overtaken("shared.txt", 99);
    expect(r.out.match(RACED)).toHaveLength(2);
    expect(lines(fx, "reviews")).toBe(3);
    expect(r.out).toContain(
      "main moved under it 3 times between its rebase and its land",
    );
    expect(r.out).toContain(
      "parked (non-interactive) — retried when its branch moves, when main moves, or now with: azelf retry 40",
    );
    expect(r.code).not.toBe(0);
    expect(git(fx.main, "log", "--format=%s", "-1")).toBe("race: move 2");
  });
});
