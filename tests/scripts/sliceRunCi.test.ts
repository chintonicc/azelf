import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  commitIn,
  endConsumer,
  git,
  makeConsumer,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import { endAfterEach } from "./runFixture";

/**
 * CI around a land, and `afterLand`.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * slice-land.sh runs the config's afterLand last and exits 3 when it fails.
 * The land stands; what must not happen is the next slice landing on top of a
 * base nobody has looked at. Two slices are done, so without the stop one run
 * lands both.
 */
describe("afterLand in the dispatcher", () => {
  const twoDone = (script: string) => {
    c = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      agent: ["true"],
      configExtra: `afterLand: ["bash", "-c", ${JSON.stringify(script)}],`,
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    commitIn(c.wt(41), "b.txt", "b\n", "feat: b");
    sh(c.wt(40), "./scripts/slice-done.sh");
    sh(c.wt(41), "./scripts/slice-done.sh");
  };
  const RUN = ["--auto", "-y", "--no-review", "--interval", "1", "40", "41"];

  it("lands the slice whose afterLand failed, then lands nothing more and says how to resume", () => {
    twoDone("exit 7");

    const r = runDispatcher(c as Consumer, RUN);

    expect(r.out).toContain(
      "✗ afterLand failed (exit 7) — #40 is landed and closed",
    );
    expect(r.out).toContain(
      "stopping: #40 landed, and afterLand failed after it.",
    );
    expect(r.out).toContain(
      "\n    ./scripts/azelf run --auto -y --no-review --interval 1 41\n",
    );
    expect(r.code).toBe(1);
    const cc = c as Consumer;
    expect(git(cc.main, "log", "-1", "--format=%s")).toBe("feat: a");
    expect(readFileSync(cc.closeFile, "utf8")).toContain("40\n");
    expect(readFileSync(cc.closeFile, "utf8")).not.toContain("41\n");
    expect(existsSync(cc.wt(41))).toBe(true);
  });

  it("changes nothing in a run when it passes, and the header names it", () => {
    twoDone("true");

    const r = runDispatcher(c as Consumer, RUN);

    expect(r.out).toContain("afterLand: bash -c true");
    expect(r.out).toContain("✓ every ticket closed — plan complete.");
    expect(r.code).toBe(0);
  });

  it("the config refuses resolverCommands that are not a list of prefixes", async () => {
    for (const value of ['"pytest"', '["pytest", " "]']) {
      c = makeConsumer({ configExtra: `resolverCommands: ${value},` });
      const r = runDispatcher(c, ["--plan"]);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        "resolverCommands must be an array of non-empty command prefixes",
      );
      await endConsumer(c);
    }
  });

  it("the config refuses an afterLand that is not a list of words", async () => {
    for (const value of ['"./health.sh"', '["./health.sh", ""]']) {
      c = makeConsumer({ configExtra: `afterLand: ${value},` });
      const r = runDispatcher(c, ["--plan"]);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        "afterLand must be an array of non-empty strings",
      );
      await endConsumer(c);
    }
  });
});

/**
 * `azelf run --no-ci`: a run that skips the gates waiting for CI, and notes
 * each land they would have judged. From consumer-b's Backend #246, where the
 * only way to land without CI was to comment `ciRuns` out of the config and
 * restart, and no land recorded that it went without.
 */
describe("azelf run --no-ci", () => {
  const RECORD = join(".slice-reviews", "landed-without-ci.md");
  /**
   * A consumer with a local gate and a CI gate that only notes it was called.
   * `when` scopes the CI gate; the slice changes `file`.
   */
  const withCi = (opts: { when?: string[]; file?: string } = {}) => {
    const fx = makeConsumer({ worktrees: [40], remote: true, gate: ["true"] });
    const called = join(fx.root, "ci-called");
    const config = join(fx.main, "slice.config.ts");
    const ci = {
      name: "CI: Tests",
      landOnly: true,
      covers: "a clean install on Linux",
      ...(opts.when ? { when: opts.when } : {}),
    };
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /gates: \[(.*)\],/,
        `gates: [$1, { ...${JSON.stringify(
          ci,
        )}, run: (ctx) => (ctx.exec(["touch", ${JSON.stringify(
          called,
        )}], ctx.worktree), { ok: true }) }],`,
      ),
    );
    commitIn(fx.wt(40), opts.file ?? "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    c = fx;
    return { fx, called };
  };

  it("does not run the CI gate, lands, and notes the land under the file's header", () => {
    const { fx, called } = withCi();
    const r = runDispatcher(fx, ["-y", "--no-ci", "--interval", "1", "40"]);

    expect(r.out).toContain("  gates before each land: `true`\n");
    expect(r.out).toContain(
      "  CI: OFF (--no-ci) — `CI: Tests` does not run before a land. It also checks: a clean install on Linux. Each land it would have judged is noted in .slice-reviews/landed-without-ci.md.",
    );
    expect(r.out).toContain("  skipped `CI: Tests` — --no-ci");
    expect(existsSync(called)).toBe(false);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");

    const head = git(fx.main, "rev-parse", "--short=7", "main");
    expect(r.out).toContain(
      "#40 landed without CI: Tests (--no-ci) — noted in .slice-reviews/landed-without-ci.md",
    );
    expect(r.out).toContain(
      "landed without CI: #40 — see .slice-reviews/landed-without-ci.md",
    );
    const record = readFileSync(join(fx.main, RECORD), "utf8");
    expect(record).toMatch(/^# Landed without a CI verdict\n/);
    expect(record).toContain(
      "covers them all. To start one by hand:\n`gh workflow run <workflow> --ref main`.",
    );
    const lines = record.split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      new RegExp(
        `^- \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d · #40 · main at ${head} · not run: CI: Tests \\(--no-ci\\)$`,
      ),
    );
    expect(r.code).toBe(0);
  });

  it("notes nothing for a slice the CI gate's when does not reach", () => {
    const { fx, called } = withCi({ when: ["docker/**"] });
    const r = runDispatcher(fx, ["-y", "--no-ci", "--interval", "1", "40"]);

    expect(r.out).toContain("  skipped `CI: Tests` — --no-ci");
    expect(existsSync(called)).toBe(false);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");
    expect(r.out).not.toContain("landed without CI");
    expect(existsSync(join(fx.main, RECORD))).toBe(false);
  });

  it("runs the CI gate without the flag, and notes nothing", () => {
    const { fx, called } = withCi();
    const r = runDispatcher(fx, ["-y", "--interval", "1", "40"]);

    expect(r.out).toContain("  gates before each land: `true`, `CI: Tests`\n");
    expect(r.out).not.toContain("CI: OFF");
    expect(existsSync(called)).toBe(true);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");
    expect(existsSync(join(fx.main, RECORD))).toBe(false);
  });

  it("stays in the command that picks the run up again", () => {
    const { fx } = withCi();
    const config = join(fx.main, "slice.config.ts");
    // The local gate red, so the run ends with the slice parked.
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        'exitCode(["true"]',
        'exitCode(["false"]',
      ),
    );
    const r = runDispatcher(fx, ["-y", "--no-ci", "--interval", "1", "40"]);

    expect(r.out).toContain("the gates are red");
    expect(r.out).toMatch(
      /To pick the run up again:\n\n {4}\S.* run -y --no-ci --interval 1 40\n/,
    );
    expect(existsSync(join(fx.main, RECORD))).toBe(false);
  });

  it("says it changes nothing when no gate waits for CI", () => {
    c = makeConsumer({ worktrees: [40], gate: ["true"] });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    const r = runDispatcher(c, ["-y", "--no-ci", "--interval", "1", "40"]);

    expect(r.out).toContain(
      "  --no-ci: no gate here waits for CI — the flag changes nothing.",
    );
    expect(r.out).not.toContain("landed without CI");
    expect(existsSync(join(c.main, RECORD))).toBe(false);
  });

  it("the config refuses an empty covers", () => {
    c = makeConsumer({ gate: ["true"] });
    const config = join(c.main, "slice.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        /gates: \[.*\],/,
        'gates: [{ name: "CI: Tests", landOnly: true, covers: " ", run: () => ({ ok: true }) }],',
      ),
    );
    const r = runDispatcher(c, ["--plan"]);

    expect(r.code).not.toBe(0);
    expect(r.out).toContain(
      "gates[0] (`CI: Tests`): covers must be a non-empty string — what this gate checks that the local gates do not",
    );
  });
});

/**
 * `afterLandCi`: the CI run the push to main starts anyway, read after the
 * land. From consumer-b, where every land cost two CI runs, one before the
 * land on a branch of its own and one on main after it.
 *
 * origin reads as github.com/acme/app and is the local bare repo underneath
 * (`insteadOf`). `gh` is a stub that answers `run list` from a file named
 * after the subject of the commit it is asked about, so a test can say what
 * CI answers for a land before the land has a SHA.
 */
describe("afterLandCi: CI on the base after a land", () => {
  const GH_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_WORLD/calls"
after() { local prev=""; for a in "\${@:2}"; do [ "$prev" = "$1" ] && { echo "$a"; return; }; prev="$a"; done; }
answer() { if [ -f "$GH_WORLD/$1" ]; then cat "$GH_WORLD/$1"; echo; else echo "$2"; fi; exit 0; }
case "$1 $2" in
  "run list")
    key=$(git log -1 --format=%s "$(after --commit "$@")" | tr -c 'a-zA-Z0-9\\n' '-')
    answer "runs-$key.json" '[]' ;;
  "run view")
    answer "jobs-$3.json" '{"jobs":[{"databaseId":1,"steps":[{"name":"Set up job"}]}]}' ;;
esac
if [ "$1" = api ]; then
  job=$(echo "$2" | sed -E 's#.*/check-runs/([0-9]+)/annotations#\\1#')
  answer "annotations-$job.json" '[]'
fi
echo "gh stub: no answer for: $*" >&2
exit 1
`;
  type Run = {
    databaseId: number;
    name: string;
    status: string;
    conclusion: string;
    url: string;
  };
  const runOf = (databaseId: number, status: string, conclusion = ""): Run => ({
    databaseId,
    name: "Tests",
    status,
    conclusion,
    url: `https://github.com/acme/app/actions/runs/${databaseId}`,
  });
  const RECORD = join(".slice-reviews", "landed-without-ci.md");

  /** Slices `worktrees`, each done with one commit `feat: <n>`. */
  const ciAfter = (worktrees: number[], deadlineMinutes = 1) => {
    const fx = makeConsumer({
      worktrees,
      remote: true,
      gate: ["true"],
      configExtra: `afterLandCi: { workflows: ["Tests"], deadlineMinutes: ${deadlineMinutes} },`,
    });
    const url = "https://github.com/acme/app.git";
    git(fx.main, "config", `url.${join(fx.root, "remote")}.insteadOf`, url);
    git(fx.main, "remote", "set-url", "origin", url);
    const world = join(fx.root, "gh");
    const bin = join(fx.root, "gh-bin");
    mkdirSync(world);
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), GH_STUB);
    chmodSync(join(bin, "gh"), 0o755);
    for (const n of worktrees) {
      commitIn(fx.wt(n), `${n}.txt`, "x\n", `feat: ${n}`);
      sh(fx.wt(n), "./scripts/slice-done.sh");
    }
    c = fx;
    return {
      fx,
      world,
      env: { PATH: `${bin}:${process.env.PATH}`, GH_WORLD: world },
      /** What `gh run list` answers for the commit with this subject. */
      runs: (subject: string, list: Run[]) =>
        writeFileSync(
          join(world, `runs-${subject.replace(/[^a-zA-Z0-9]/g, "-")}.json`),
          JSON.stringify(list),
        ),
      calls: () =>
        existsSync(join(world, "calls"))
          ? readFileSync(join(world, "calls"), "utf8")
          : "",
    };
  };
  const head = (fx: Consumer) => git(fx.main, "rev-parse", "--short=7", "main");

  it("reads a green run on the landed SHA, and the run goes on", () => {
    const { fx, env, runs, calls } = ciAfter([40]);
    runs("feat: 40", [runOf(11, "completed", "success")]);
    const r = runDispatcher(fx, ["-y", "--interval", "1", "40"], { env });

    expect(r.out).toContain(
      "  CI after each land: `Tests` on the landed SHA, read each round — a red one stops the landing.",
    );
    expect(r.out).toContain(
      `  CI on main at ${head(fx)} (#40's land): \`Tests\` passed`,
    );
    expect(calls()).toContain(
      `run list -R acme/app --commit ${git(
        fx.main,
        "rev-parse",
        "main",
      )} --branch main`,
    );
    expect(existsSync(join(fx.main, RECORD))).toBe(false);
    expect(r.code, r.ending).toBe(0);
  });

  it("stops before the next land on a red run, with its URL and the command to go on", () => {
    const { fx, env, runs } = ciAfter([40, 41]);
    runs("feat: 40", [runOf(12, "completed", "failure")]);
    runs("feat: 41", [runOf(13, "completed", "success")]);
    const r = runDispatcher(fx, ["-y", "--interval", "1", "40", "41"], {
      env,
    });
    const sha = head(fx);

    expect(git(fx.main, "log", "-1", "--format=%s"), r.ending).toBe("feat: 40");
    expect(r.out).toContain(
      `  ✗ CI on main at ${sha} (#40's land): \`Tests\` ended in failure — https://github.com/acme/app/actions/runs/12`,
    );
    expect(r.out).toContain(
      `stopping: #40 landed, and CI \`Tests\` is red on main at ${sha} after it. It stays landed and closed; nothing else lands until main has been looked at.`,
    );
    expect(r.out).toMatch(
      /Fix main, then pick the run up again:\n\n {4}\S.* run -y --interval 1 41\n/,
    );
    expect(r.code, r.ending).toBe(1);
  });

  it("judges a run cancelled by its own next land with that land's run", async () => {
    const { fx, env, runs } = ciAfter([40, 41]);
    runs("feat: 40", [runOf(14, "in_progress")]);
    runs("feat: 41", [runOf(15, "completed", "success")]);
    d = startDispatcher(fx, ["-y", "--interval", "1", "40", "41"], { env });
    await d.until("landing #41 …");
    // The push of #41 to main cancels the run still going on #40's SHA.
    runs("feat: 40", [runOf(14, "completed", "cancelled")]);
    expect(await d.exited).toBe(0);

    const sha = head(fx);
    expect(d.output()).toMatch(
      new RegExp(
        `CI on main at [0-9a-f]{7} \\(#40's land\\): \`Tests\` was cancelled by a newer push — judged with #41's land at ${sha}`,
      ),
    );
    expect(d.output()).toContain(
      `  CI on main at ${sha} (#41's land): \`Tests\` passed`,
    );
    expect(d.output()).not.toContain("stopping:");
    expect(existsSync(join(fx.main, RECORD))).toBe(false);
  });

  it("leaves a run cancelled by someone else's push to the next run on main", async () => {
    const { fx, env, runs } = ciAfter([40]);
    runs("feat: 40", [runOf(18, "in_progress")]);
    d = startDispatcher(fx, ["-y", "--interval", "1", "40"], { env });
    await d.until("waiting for CI on main for #40");
    const other = join(fx.root, "other");
    git(fx.root, "clone", "-q", join(fx.root, "remote"), other);
    commitIn(other, "o.txt", "o\n", "someone else");
    git(other, "push", "-q", "origin", "main");
    runs("feat: 40", [runOf(18, "completed", "cancelled")]);
    expect(await d.exited).toBe(0);

    expect(d.output()).toContain(
      `\`Tests\` was cancelled, and main has moved past it (now ${git(
        other,
        "rev-parse",
        "--short=7",
        "HEAD",
      )}) — the next run on main decides`,
    );
    expect(existsSync(join(fx.main, RECORD))).toBe(false);
  });

  it("notes a run that never started, in GitHub's words, and stops nothing", () => {
    const { fx, env, runs, world } = ciAfter([40, 41]);
    runs("feat: 40", [runOf(16, "completed", "failure")]);
    writeFileSync(
      join(world, "jobs-16.json"),
      JSON.stringify({ jobs: [{ databaseId: 160, steps: [] }] }),
    );
    writeFileSync(
      join(world, "annotations-160.json"),
      JSON.stringify([
        { annotation_level: "failure", message: "out of minutes" },
      ]),
    );
    runs("feat: 41", [runOf(17, "completed", "success")]);
    const r = runDispatcher(fx, ["-y", "--interval", "1", "40", "41"], {
      env,
    });

    expect(git(fx.main, "log", "-1", "--format=%s"), r.ending).toBe("feat: 41");
    expect(r.out).toMatch(
      /CI on main at [0-9a-f]{7} \(#40's land\): `Tests` did not start — GitHub: "out of minutes"/,
    );
    expect(r.out).not.toContain("stopping:");
    expect(readFileSync(join(fx.main, RECORD), "utf8")).toMatch(
      /^- .* · #40 · main at [0-9a-f]{7} · not run: CI on main: Tests \(did not start\)$/m,
    );
    expect(r.out).toContain(
      "landed without CI: #40 — see .slice-reviews/landed-without-ci.md",
    );
    expect(r.code, r.ending).toBe(0);
  });

  it("notes a land whose run did not appear before the deadline", () => {
    const { fx, env } = ciAfter([40], 0.05);
    const r = runDispatcher(fx, ["-y", "--interval", "1", "40"], { env });
    const sha = head(fx);

    expect(r.out).toContain(
      `  CI on main at ${sha} (#40's land): no \`Tests\` run after 0.05 minutes — not checked (does it run on a push to main?)`,
    );
    expect(readFileSync(join(fx.main, RECORD), "utf8")).toContain(
      `· #40 · main at ${sha} · not run: CI on main: Tests (no run on main after 0.05 minutes)\n`,
    );
    expect(r.code, r.ending).toBe(0);
  });

  it("reads nothing under --no-ci, and notes the land", () => {
    const { fx, env, calls } = ciAfter([40]);
    const r = runDispatcher(fx, ["-y", "--no-ci", "--interval", "1", "40"], {
      env,
    });

    expect(r.out).toContain(
      "  CI after each land: off (--no-ci) — each land is noted in .slice-reviews/landed-without-ci.md.",
    );
    expect(r.out).not.toContain("the flag changes nothing");
    expect(git(fx.main, "log", "-1", "--format=%s"), r.ending).toBe("feat: 40");
    expect(calls()).not.toContain("run list");
    expect(readFileSync(join(fx.main, RECORD), "utf8")).toMatch(
      /^- .* · #40 · main at [0-9a-f]{7} · not run: CI after the land: Tests \(--no-ci\)$/m,
    );
  });

  it("waits at the end of the run for a land whose run is still going", async () => {
    const { fx, env, runs } = ciAfter([40]);
    runs("feat: 40", [runOf(19, "in_progress")]);
    d = startDispatcher(fx, ["-y", "--interval", "1", "40"], { env });
    await d.until("waiting for CI on main for #40 (at most 1 min) …");
    await d.until("(#40's land): `Tests` running");
    runs("feat: 40", [runOf(19, "completed", "success")]);
    expect(await d.exited).toBe(0);

    const out = d.output();
    expect(out.indexOf("(#40's land): `Tests` passed")).toBeGreaterThan(
      out.indexOf("waiting for CI on main for #40"),
    );
  });

  it("stops waiting on Ctrl-C, and says where to read what it did not", async () => {
    const { fx, env, runs } = ciAfter([40]);
    runs("feat: 40", [runOf(20, "in_progress")]);
    d = startDispatcher(fx, ["-y", "--interval", "1", "40"], { env });
    await d.until("(#40's land): `Tests` running");
    process.kill(d.pid, "SIGINT");
    expect(await d.exited).toBe(130);

    expect(d.output()).toContain(
      `  not waited for: CI on main for #40's land — gh run list -R acme/app --commit ${git(
        fx.main,
        "rev-parse",
        "main",
      )} --branch main shows it`,
    );
  });

  it("the config refuses no workflow, and a deadline that is not positive", async () => {
    for (const [value, said] of [
      ["{ workflows: [] }", "afterLandCi must be { workflows: [...] }"],
      [
        '{ workflows: ["Tests"], deadlineMinutes: 0 }',
        "afterLandCi.deadlineMinutes must be a positive number of minutes, not 0",
      ],
    ] as const) {
      c = makeConsumer({ configExtra: `afterLandCi: ${value},` });
      const r = runDispatcher(c, ["--plan"]);

      expect(r.code).not.toBe(0);
      expect(r.out).toContain(said);
      await endConsumer(c);
    }
  });
});
