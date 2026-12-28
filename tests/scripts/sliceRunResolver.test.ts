import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  commitIn,
  git,
  makeConsumer,
  runDispatcher,
  sh,
} from "./fixture";
import { endAfterEach, rebaseInProgress } from "./runFixture";

/**
 * The resolver on a rebase that conflicts.
 */

let c: Consumer | undefined;
endAfterEach(() => {
  c = undefined;
});

/**
 * The resolver edits and azelf runs the git. The fake resolver below keeps
 * both sides of every hunk — the conflicts here are line-level, so that is a
 * correct resolution — and logs each call.
 */
describe("resolving a rebase conflict", () => {
  const RESOLVE_BOTH = `for f in $(git diff --name-only --diff-filter=U); do
  grep -vE '^(<<<<<<<|=======|>>>>>>>)' "$f" > "$f.resolved" || true
  mv "$f.resolved" "$f"
done`;

  /** A consumer whose ticket/40 conflicts with main in each of `files`. */
  const conflicting = (
    resolver: string,
    files = ["a.txt"],
    opts: Parameters<typeof makeConsumer>[0] = {},
  ) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      resolve: ["bash", "-c", resolver, "resolver"],
      ...opts,
    });
    for (const f of files) commitIn(fx.wt(40), f, "branch\n", `feat: ${f}`);
    for (const f of files) commitIn(fx.main, f, "main\n", `main: ${f}`);
    sh(fx.wt(40), "./scripts/slice-done.sh --leave-conflict");
    return fx;
  };

  /** Logs the call and the prompt, then does `body`. */
  const logged = (root: string, body: string) =>
    `echo call >> ${JSON.stringify(join(root, "calls"))}
printf '%s\\n' "$1" >> ${JSON.stringify(join(root, "prompts"))}
${body}`;

  const calls = (fx: Consumer) =>
    existsSync(join(fx.root, "calls"))
      ? readFileSync(join(fx.root, "calls"), "utf8").trim().split("\n").length
      : 0;

  const auto = ["--auto", "--once", "-y", "--no-review", "40"];

  it("stages the resolution and continues the rebase itself", () => {
    // The resolver is written after the consumer, so it can log under its root.
    c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"');
    writeFileSync(join(c.root, "resolver.sh"), logged(c.root, RESOLVE_BOTH));

    const r = runDispatcher(c, auto);

    expect(r.out).toContain("✓ rebased onto main, clean, no markers left");
    expect(r.code).toBe(0);
    expect(calls(c)).toBe(1);
    // Both sides: main's first, because a rebase replays the branch onto it.
    expect(readFileSync(join(c.main, "a.txt"), "utf8")).toBe("main\nbranch\n");
    expect(
      readFileSync(join(c.main, ".slice-reviews", "conflict-40.md"), "utf8"),
    ).toContain("ACCEPTED");
    const prompt = readFileSync(join(c.root, "prompts"), "utf8");
    expect(prompt).toContain("  a.txt");
    expect(prompt).toMatch(/stopped replaying [0-9a-f]+ feat: a\.txt/);
    expect(prompt).toContain("azelf stages the files above");
  });

  it("says in the rebase's own state that the rebase is its resolver's", () => {
    c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"');
    writeFileSync(
      join(c.root, "resolver.sh"),
      `cp "$(git rev-parse --git-path rebase-merge)/azelf-resolver" ../mark
${RESOLVE_BOTH}`,
    );

    const r = runDispatcher(c, auto);

    expect(r.code).toBe(0);
    const mark = readFileSync(join(c.root, "mark"), "utf8");
    expect(mark).toMatch(/^pid=\d+\nstarted=.+\nlabel=#40\nsince=/);
  });

  it("calls the resolver again for every commit that stops", () => {
    c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"', [
      "a.txt",
      "b.txt",
    ]);
    writeFileSync(join(c.root, "resolver.sh"), logged(c.root, RESOLVE_BOTH));

    const r = runDispatcher(c, auto);

    expect(r.out).toContain("the next commit stops too (1 file)");
    expect(r.code).toBe(0);
    expect(calls(c)).toBe(2);
    expect(git(c.main, "log", "--format=%s", "-2")).toBe(
      "feat: b.txt\nfeat: a.txt",
    );
  });

  /**
   * The resolver may run what the config names, and is told so; without a
   * list it is told it can run nothing. The fake resolver gets the allowed
   * prefixes after the prompt (fixture.ts) and logs them.
   */
  it("tells the resolver what it may run, and allows exactly that", () => {
    c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$@"', ["a.txt"], {
      configExtra: 'resolverCommands: ["npm run test", "pytest"],',
    });
    writeFileSync(
      join(c.root, "resolver.sh"),
      `${logged(c.root, RESOLVE_BOTH)}
shift; printf '%s\n' "$@" > ../allowed`,
    );

    const r = runDispatcher(c, auto);

    expect(r.code).toBe(0);
    expect(readFileSync(join(c.root, "prompts"), "utf8")).toContain(
      "The checks you may run, and the only commands you may run: `npm run test`, `pytest`. Run them before you finish.",
    );
    expect(readFileSync(join(c.root, "allowed"), "utf8")).toBe(
      "npm run test\npytest\n",
    );
  });

  it("tells a resolver with no commands that the gates run after it", () => {
    c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"');
    writeFileSync(join(c.root, "resolver.sh"), logged(c.root, RESOLVE_BOTH));

    runDispatcher(c, auto);

    expect(readFileSync(join(c.root, "prompts"), "utf8")).toContain(
      "You cannot run commands in this session. azelf runs the project's gates after you, and calls you once more with their output if they are red.",
    );
  });

  /**
   * A red gate right after a resolution goes back to the resolver once, with
   * the gate's output. On consumer-b that was a generated file's count, one
   * too high, and the slice parked on it. The gate here wants a.txt to read
   * `fixed`; the resolver's second call, told what the gates said, writes it.
   */
  describe("when the gates are red after the resolution", () => {
    const REPAIR = `if [[ "$1" == *"WHAT THE GATES SAID"* ]]; then
  echo fixed > a.txt
else
${RESOLVE_BOTH}
fi`;
    const redUntilFixed = (repair = REPAIR) => {
      const fx = conflicting(
        'bash "$(dirname "$PWD")/resolver.sh" "$1"',
        ["a.txt"],
        {
          gate: ["grep", "-qx", "fixed", "a.txt"],
        },
      );
      writeFileSync(join(fx.root, "resolver.sh"), logged(fx.root, repair));
      return fx;
    };

    it("gives the resolver one round with the gate's output, commits the repair, and lands", () => {
      c = redUntilFixed();

      const r = runDispatcher(c, auto);

      expect(r.out).toContain(
        "the gates are red after the resolution — giving the resolver one round with their output …",
      );
      expect(r.out).toContain(
        "✓ repaired a.txt and committed — the gates run again",
      );
      expect(r.code).toBe(0);
      expect(calls(c)).toBe(2);
      expect(readFileSync(join(c.main, "a.txt"), "utf8")).toBe("fixed\n");
      expect(git(c.main, "log", "--format=%s", "-1")).toMatch(
        /^fix: the resolution — the gates said: /,
      );
      const prompts = readFileSync(join(c.root, "prompts"), "utf8");
      expect(prompts).toContain("WHAT THE GATES SAID:");
      expect(prompts).toContain(
        "1. Edit only the files this branch changes:\n\n  a.txt",
      );
      expect(
        readFileSync(join(c.main, ".slice-reviews", "repair-40.md"), "utf8"),
      ).toContain("ACCEPTED: a.txt edited and committed");
    });

    it("tells the repair where the gate's whole output is", () => {
      const fx = conflicting(
        'bash "$(dirname "$PWD")/resolver.sh" "$1"',
        ["a.txt"],
        {
          gate: [
            "bash",
            "-c",
            'for i in $(seq 40); do echo "row $i"; done; grep -qx fixed a.txt',
          ],
        },
      );
      writeFileSync(join(fx.root, "resolver.sh"), logged(fx.root, REPAIR));
      c = fx;

      const r = runDispatcher(c, auto);

      expect(r.code).toBe(0);
      expect(readFileSync(join(c.root, "prompts"), "utf8")).toMatch(
        /The whole output is in \S+\/\.slice-reviews\/last-gate\.log\./,
      );
      expect(readFileSync(join(c.main, "a.txt"), "utf8")).toBe("fixed\n");
    });

    it("rejects a repair that strays, resets the branch, and parks", () => {
      c = redUntilFixed(`if [[ "$1" == *"WHAT THE GATES SAID"* ]]; then
  echo fixed > a.txt; echo x > other.txt
else
${RESOLVE_BOTH}
fi`);

      const r = runDispatcher(c, auto);

      expect(r.out).toContain(
        "✗ repair rejected — it changed other.txt, which this slice does not; the branch is as the gates judged it.",
      );
      expect(r.out).toContain("the gates are red");
      expect(r.code).toBe(1);
      expect(existsSync(join(c.wt(40), "other.txt"))).toBe(false);
      expect(readFileSync(join(c.wt(40), "a.txt"), "utf8")).toBe(
        "main\nbranch\n",
      );
    });

    it("parks when the gates are red after the repair too, once", () => {
      c = redUntilFixed(`if [[ "$1" == *"WHAT THE GATES SAID"* ]]; then
  echo still-wrong > a.txt
else
${RESOLVE_BOTH}
fi`);

      const r = runDispatcher(c, auto);

      expect(r.out).toContain("✓ repaired a.txt and committed");
      expect(r.out).toContain("the gates are red after the repair too");
      expect(r.code).toBe(1);
      expect(calls(c)).toBe(2);
    });

    it("does not call the resolver for a slice whose rebase was clean", () => {
      c = makeConsumer({
        worktrees: [40],
        remote: true,
        resolve: ["bash", "-c", `echo call >> ../calls`, "resolver"],
        gate: ["false"],
      });
      commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
      sh(c.wt(40), "./scripts/slice-done.sh");

      const r = runDispatcher(c, auto);

      expect(r.out).toContain("the gates are red");
      expect(r.out).not.toContain("giving the resolver one round");
      expect(existsSync(join(c.root, "calls"))).toBe(false);
    });
  });

  /**
   * Another process holds the worktree's index lock when azelf stages the
   * resolution: on consumer-a it was gone seconds later, and a correct
   * resolution had been thrown away. The resolver here resolves, then takes
   * the lock itself, the way that outside process did.
   */
  describe("when the worktree's index is locked", () => {
    // Its own stdio, or the dispatcher would wait for the pipe it holds open.
    const takeLock = (releaseAfter: string | null) => `${RESOLVE_BOTH}
lock="$(git rev-parse --absolute-git-dir)/index.lock"
touch "$lock"
${
  releaseAfter
    ? `(sleep ${releaseAfter}; rm -f "$lock") </dev/null >/dev/null 2>&1 &`
    : ""
}`;
    const fast = { env: { SLICE_LOCK_RETRY_MS: "40" } };

    it("waits for a lock that goes, and keeps the resolution", () => {
      c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"');
      writeFileSync(join(c.root, "resolver.sh"), takeLock("1"));

      const r = runDispatcher(c, auto, fast);

      expect(
        r.out.match(
          /the worktree's index is locked \(another git process\?\)/g,
        ),
      ).toHaveLength(1);
      expect(r.out).toContain("✓ rebased onto main, clean, no markers left");
      expect(r.out).not.toContain("resolution rejected");
      expect(r.code).toBe(0);
      expect(readFileSync(join(c.main, "a.txt"), "utf8")).toBe(
        "main\nbranch\n",
      );
    });

    it("rejects with the lock's path when it stays, and says the rebase is still there", () => {
      c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"');
      writeFileSync(join(c.root, "resolver.sh"), takeLock(null));

      const r = runDispatcher(c, auto, fast);

      const lock = join(
        git(c.wt(40), "rev-parse", "--absolute-git-dir"),
        "index.lock",
      );
      expect(r.out).toContain(
        `✗ resolution rejected — the worktree's index stayed locked for 3 s (${lock}) — if no git process is running there, it is stale: remove it and run azelf retry 40`,
      );
      expect(r.out).toContain(
        "the rebase could not be aborted either — it is still in progress in",
      );
      expect(r.out).not.toContain("the branch is as it was");
      expect(r.code).toBe(1);
      expect(rebaseInProgress(c.wt(40))).toBe(true);
    });
  });

  /**
   * A land elsewhere moves the base while the resolver works: a second
   * dispatcher on consumer-a did, a minute before a two-stop resolution
   * finished, and the resolution was judged against the new commit.
   */
  describe("when the base moves during the resolution", () => {
    /** Shell that commits `text` to `file` on main. */
    const moveMain = (fx: Consumer, file: string, text: string) =>
      `(cd ${JSON.stringify(
        fx.main,
      )} && printf '%s\\n' ${text} > ${file} && git add ${file} && git commit -qm "main: moved ${file}")`;

    const withResolver = (body: (fx: Consumer) => string) => {
      const fx = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"');
      writeFileSync(join(fx.root, "resolver.sh"), logged(fx.root, body(fx)));
      return fx;
    };

    it("keeps the resolution and rebases over the new commits", () => {
      c = withResolver(
        (fx) => `${RESOLVE_BOTH}\n${moveMain(fx, "other.txt", "other")}`,
      );

      const r = runDispatcher(c, auto);

      expect(r.out).toMatch(
        /main moved during the resolution \([0-9a-f]{7} → [0-9a-f]{7}\) — rebasing onto the new commits/,
      );
      expect(r.out).not.toContain("resolution rejected");
      expect(r.code).toBe(0);
      expect(calls(c)).toBe(1);
      expect(git(c.main, "log", "--format=%s", "-2")).toBe(
        "feat: a.txt\nmain: moved other.txt",
      );
      expect(
        readFileSync(join(c.main, ".slice-reviews", "conflict-40.md"), "utf8"),
      ).toContain("ACCEPTED");
    });

    it("resolves once more when the new commits conflict too", () => {
      c = withResolver(
        (fx) => `${RESOLVE_BOTH}
if [ ! -f ${JSON.stringify(join(fx.root, "moved"))} ]; then
  touch ${JSON.stringify(join(fx.root, "moved"))}
  ${moveMain(fx, "a.txt", "main2")}
fi`,
      );

      const r = runDispatcher(c, auto);

      expect(r.code).toBe(0);
      expect(calls(c)).toBe(2);
      expect(git(c.main, "log", "--format=%s", "-2")).toBe(
        "feat: a.txt\nmain: moved a.txt",
      );
    });

    it("parks after two passes, and keeps what was resolved", () => {
      c = withResolver(
        (fx) => `${RESOLVE_BOTH}
${moveMain(
  fx,
  "a.txt",
  `"main$(wc -l < ${JSON.stringify(join(fx.root, "calls"))} | tr -d ' ')"`,
)}`,
      );

      const r = runDispatcher(c, auto);

      expect(r.out).toContain(
        "✗ #40 did not land — main moved twice while the agent was resolving, and the newest commits conflict too",
      );
      expect(r.code).toBe(1);
      expect(calls(c)).toBe(2);
      expect(rebaseInProgress(c.wt(40))).toBe(false);
      // On the base the second pass rebased onto: main before its last move.
      const wt = c.wt(40);
      expect(() =>
        git(wt, "merge-base", "--is-ancestor", "main~1", "HEAD"),
      ).not.toThrow();
    });
  });

  /**
   * Without --auto the conflict is only offered at a prompt, and `-y` parks
   * before the offer. --auto-resolve hands it over anyway.
   */
  describe("--auto-resolve without --auto", () => {
    const released = ["--once", "-y", "40"];
    const BLOCK = ["bash", "-c", "echo 'VERDICT: BLOCK'", "reviewer"];

    it("hands the conflict to the agent and lands the slice", () => {
      c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"');
      writeFileSync(join(c.root, "resolver.sh"), logged(c.root, RESOLVE_BOTH));

      const r = runDispatcher(c, ["--auto-resolve", ...released]);

      expect(r.out).toContain(
        "conflicts: --auto-resolve — a failed rebase is handed to the agent, re-verified and gated. Review is OFF: the gates are the only check on a resolution.",
      );
      expect(r.code).toBe(0);
      expect(calls(c)).toBe(1);
      expect(readFileSync(join(c.main, "a.txt"), "utf8")).toBe(
        "main\nbranch\n",
      );
    });

    it("parks without the flag, and names it", () => {
      c = conflicting('bash "$(dirname "$PWD")/resolver.sh" "$1"');
      writeFileSync(join(c.root, "resolver.sh"), logged(c.root, RESOLVE_BOTH));

      const r = runDispatcher(c, released);

      expect(r.out).toMatch(
        /parked \(non-interactive\) — .*\n {5}--auto-resolve lets the agent resolve it\./,
      );
      expect(r.code).toBe(1);
      expect(calls(c)).toBe(0);
    });

    it("does not name the flag once the agent has tried", () => {
      c = conflicting("echo 'IRRECONCILABLE: no'");
      const r = runDispatcher(c, ["--auto-resolve", ...released]);
      expect(r.code).toBe(1);
      expect(r.out).not.toContain("--auto-resolve lets the agent");
    });

    it("lets the spec review block a slice that was resolved", () => {
      c = conflicting(RESOLVE_BOTH, ["a.txt"], { review: BLOCK });

      const r = runDispatcher(c, ["--auto-resolve", "--review", ...released]);

      expect(r.out).toContain(
        "the spec review blocks a slice that was resolved.",
      );
      expect(r.out).toContain("#40 not landed — spec review says BLOCK.");
      expect(r.code).toBe(1);
      expect(git(c.main, "log", "-1", "--format=%s")).toBe("main: a.txt");
    });

    it("leaves the review advisory for a slice that was not resolved", () => {
      c = makeConsumer({
        worktrees: [40],
        remote: true,
        review: BLOCK,
        resolve: ["true"],
      });
      commitIn(c.wt(40), "a.txt", "branch\n", "feat: a.txt");
      sh(c.wt(40), "./scripts/slice-done.sh");

      const r = runDispatcher(c, ["--auto-resolve", "--review", ...released]);

      expect(r.out).toContain("review is advisory here");
      expect(r.code).toBe(0);
      expect(git(c.main, "log", "-1", "--format=%s")).toBe("feat: a.txt");
    });

    it("refuses both flags together", () => {
      c = conflicting(RESOLVE_BOTH);
      const r = runDispatcher(c, [
        "--auto-resolve",
        "--no-auto-resolve",
        ...released,
      ]);
      expect(r.code).toBe(64);
      expect(r.out).toContain("contradict each other");
    });

    it("refuses before dispatch when the agent has no resolver", () => {
      // A fake agent that can review and cannot resolve.
      c = makeConsumer({ worktrees: [40], remote: true, review: ["true"] });
      commitIn(c.wt(40), "a.txt", "branch\n", "feat: a.txt");
      sh(c.wt(40), "./scripts/slice-done.sh");

      const r = runDispatcher(c, ["--auto-resolve", ...released]);

      expect(r.code).toBe(1);
      expect(r.out).toContain(
        "declares no resolver — --auto-resolve has nothing to run",
      );
      expect(git(c.main, "log", "-1", "--format=%s")).not.toBe("feat: a.txt");
    });
  });

  it("gives up when the resolver says the sides cannot coexist", () => {
    c = conflicting("echo 'IRRECONCILABLE: both sides rewrite the same line'");
    const head = git(c.wt(40), "rev-parse", "HEAD");

    const r = runDispatcher(c, auto);

    expect(r.out).toContain(
      "resolution rejected — the resolver says the two sides cannot coexist: both sides rewrite the same line",
    );
    expect(r.out).toContain(
      "to re-port it by hand: azelf hold 40, rebase it onto main in its worktree and commit, then azelf release 40 — the moved branch retries the land",
    );
    // Nothing of this run's landed under it.
    expect(r.out).not.toContain("it collides with");
    expect(r.code).toBe(1);
    expect(git(c.wt(40), "rev-parse", "HEAD")).toBe(head);
    expect(rebaseInProgress(c.wt(40))).toBe(false);
    expect(existsSync(c.closeFile)).toBe(false);
    // The same run's flags, without --once.
    expect(r.out).toContain(
      "To pick the run up again:\n\n    ./scripts/azelf run --auto -y --no-review 40\n",
    );

    // A second run gives up again, and the first attempt's report stays.
    expect(runDispatcher(c, auto).code).toBe(1);
    const report = readFileSync(
      join(c.main, ".slice-reviews", "conflict-40.md"),
      "utf8",
    );
    expect(report.split("# Conflict resolution — #40").length).toBe(2);
    expect(report).toMatch(
      /## Attempt 1 — .*\n\nREJECTED: [\s\S]*### Stop 1: a\.txt[\s\S]*## Attempt 2 — .*\n\nREJECTED: [\s\S]*### Stop 1: a\.txt/,
    );
  });

  it("names the land it collided with, when this run made it", () => {
    c = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      resolve: [
        "bash",
        "-c",
        "echo 'IRRECONCILABLE: both rewrite a.txt'",
        "resolver",
      ],
    });
    commitIn(c.wt(40), "a.txt", "forty\n", "feat: 40");
    sh(c.wt(40), "./scripts/slice-done.sh");
    commitIn(c.wt(41), "a.txt", "forty-one\n", "feat: 41");
    sh(c.wt(41), "./scripts/slice-done.sh");

    const r = runDispatcher(c, [
      "--auto",
      "-y",
      "--no-review",
      "--interval",
      "1",
      "40",
      "41",
    ]);

    expect(r.out).toContain(
      "it collides with #40, which landed a.txt while #41 was open",
    );
    expect(r.out).toContain(
      "to re-port it by hand: azelf hold 41, rebase it onto main in its worktree and commit, then azelf release 41 — the moved branch retries the land",
    );
    expect(r.code).toBe(1);
  });

  it("rejects a resolution that edits a file it was not given", () => {
    c = conflicting(`${RESOLVE_BOTH}
echo stray >> package.json`);
    writeFileSync(join(c.main, "package.json"), "{}\n");
    git(c.main, "add", "package.json");
    git(c.main, "commit", "-qm", "chore: package.json");
    const head = git(c.wt(40), "rev-parse", "HEAD");

    const r = runDispatcher(c, auto);

    expect(r.out).toContain(
      "resolution rejected — the worktree is dirty outside the conflicted files (package.json)",
    );
    expect(r.code).toBe(1);
    expect(git(c.wt(40), "rev-parse", "HEAD")).toBe(head);
    expect(rebaseInProgress(c.wt(40))).toBe(false);
  });
});
