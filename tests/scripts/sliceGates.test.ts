import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Exec,
  type Gate,
  type GateContext,
  type GateEnd,
  baselineDiff,
  ciRuns,
  exitCode,
  exitCodeOverFiles,
  gateApplies,
  gateLabel,
  gateLine,
  ghRepoOf,
  multisetDifference,
  runGates,
} from "@/scripts/slice-gates";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git } from "./fixture";

/**
 * Every behaviour here exists because the gate got it wrong once for real —
 * ADR 0001 #28 (the tsc gate blamed #12 for three errors that were verbatim
 * on master) and the 2026-09-07 tree-wide format under a live session. The
 * commands are scripted, not run: what is under test is the SHAPE of each
 * check, and a fake exec makes the shape visible in the assertions.
 */

type Call = { cmd: string[]; cwd: string };

/** An exec that answers by (first word of cmd, cwd) and records every call. */
function fakeExec(answers: Record<string, { ok: boolean; out: string }>): {
  exec: Exec;
  calls: Call[];
} {
  const calls: Call[] = [];
  const exec: Exec = (cmd, cwd) => {
    calls.push({ cmd, cwd });
    const key = `${cmd[0]}@${cwd}`;
    return answers[key] ?? answers[cmd[0] as string] ?? { ok: true, out: "" };
  };
  return { exec, calls };
}

let worktree: string;
const BASELINE = "/main";

beforeEach(() => {
  worktree = mkdtempSync(join(tmpdir(), "slice-gates-"));
});
afterEach(() => {
  rmSync(worktree, { recursive: true, force: true });
});

const ctxWith = (
  exec: Exec,
  changedFiles: string[] = ["lib/a.ts"],
): GateContext => ({ worktree, baselineDir: BASELINE, changedFiles, exec });

describe("exitCode", () => {
  it("passes on exit zero and runs in the worktree", () => {
    const { exec, calls } = fakeExec({ bun: { ok: true, out: "9 passed" } });
    const gate = exitCode(["bun", "run", "test"]);
    expect(gate.run(ctxWith(exec))).toEqual({ ok: true, output: "9 passed" });
    expect(calls).toEqual([{ cmd: ["bun", "run", "test"], cwd: worktree }]);
  });

  it("fails on a non-zero exit, naming the command and carrying the hint", () => {
    const { exec } = fakeExec({
      bun: { ok: false, out: "1 failed\n\nFAIL lib/a.test.ts" },
    });
    const gate = exitCode(["bun", "run", "test"], {
      hint: "the unit suite is red",
    });
    const r = gate.run(ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe("`bun run test` failed (the unit suite is red)");
    // All of it, for the file a long run is kept in; `detail` is the tail.
    expect(r.output).toBe("1 failed\n\nFAIL lib/a.test.ts");
    expect(r.detail).toEqual(["1 failed", "FAIL lib/a.test.ts"]);
  });
});

describe("exitCodeOverFiles", () => {
  it("appends the changed files that still exist, and only those", () => {
    writeFileSync(join(worktree, "kept.ts"), "");
    const { exec, calls } = fakeExec({});
    const gate = exitCodeOverFiles(["bunx", "biome", "check"]);
    expect(
      gate.run(ctxWith(exec, ["kept.ts", "deleted-by-the-slice.ts"])).ok,
    ).toBe(true);
    expect(calls).toEqual([
      { cmd: ["bunx", "biome", "check", "kept.ts"], cwd: worktree },
    ]);
  });

  it("passes WITHOUT running when nothing changed survives — no paths would mean the whole tree", () => {
    const { exec, calls } = fakeExec({});
    const gate = exitCodeOverFiles(["bunx", "biome", "check"]);
    expect(gate.run(ctxWith(exec, ["gone.ts"])).ok).toBe(true);
    expect(calls).toEqual([]);
  });

  it("fails on a non-zero exit with the hint", () => {
    writeFileSync(join(worktree, "a.ts"), "");
    const { exec } = fakeExec({ bunx: { ok: false, out: "a.ts lint/x" } });
    const gate = exitCodeOverFiles(["bunx", "biome", "check"], {
      hint: "run ./scripts/format.sh",
    });
    const r = gate.run(ctxWith(exec, ["a.ts"]));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe(
      "`bunx biome check` failed on the changed files (run ./scripts/format.sh)",
    );
  });
});

describe("multisetDifference", () => {
  it("is empty when the candidate is a permutation of the baseline", () => {
    expect(multisetDifference(["a", "b", "c"], ["c", "a", "b"])).toEqual([]);
  });

  it("reports what is not in the baseline", () => {
    expect(multisetDifference(["a"], ["a", "b"])).toEqual(["b"]);
  });

  it("counts a DUPLICATE of a baseline entry as new — a multiset, not a Set", () => {
    expect(multisetDifference(["a"], ["a", "a"])).toEqual(["a"]);
  });

  it("does not care about errors the candidate fixed", () => {
    expect(multisetDifference(["a", "b"], ["b"])).toEqual([]);
  });
});

describe("baselineDiff", () => {
  // The tsc configuration from slice.config.ts, spelled out so the test does
  // not depend on the config module (which reads git at import time).
  const tsc = () =>
    baselineDiff({
      cmd: ["bunx", "tsc", "--noEmit"],
      errorMatch: /error TS/,
      normalize: (l) => l.replace(/\(\d+,\d+\)/, ""),
    });

  const MAIN = [
    "db/remote/queries.ts(40,3): error TS2345: Argument of type 'X'",
    "app/_layout.tsx(12,9): error TS2322: Type 'A' is not assignable",
    "Found 2 errors.",
  ].join("\n");

  it("runs the command in the baseline dir AND the worktree", () => {
    const { exec, calls } = fakeExec({
      [`bunx@${BASELINE}`]: { ok: false, out: MAIN },
      [`bunx@${worktree}`]: { ok: false, out: MAIN },
    });
    expect(tsc().run(ctxWith(exec))).toMatchObject({ ok: true });
    expect(calls.map((c) => c.cwd)).toEqual([BASELINE, worktree]);
  });

  it("does NOT block on an error already on master, even in a file the slice touched", () => {
    const { exec } = fakeExec({
      [`bunx@${BASELINE}`]: { ok: false, out: MAIN },
      [`bunx@${worktree}`]: { ok: false, out: MAIN },
    });
    const r = tsc().run(
      ctxWith(exec, ["db/remote/queries.ts", "app/_layout.tsx"]),
    );
    expect(r).toMatchObject({ ok: true });
  });

  it("does NOT block when an existing error only moved lines", () => {
    const shifted = MAIN.replace("(40,3)", "(57,3)").replace(
      "(12,9)",
      "(13,9)",
    );
    const { exec } = fakeExec({
      [`bunx@${BASELINE}`]: { ok: false, out: MAIN },
      [`bunx@${worktree}`]: { ok: false, out: shifted },
    });
    expect(tsc().run(ctxWith(exec))).toMatchObject({ ok: true });
  });

  it("DOES block on a new error, in a file the slice never edited", () => {
    const introduced =
      "lib/untouched.ts(3,1): error TS2554: Expected 1 arguments, but got 2";
    const { exec } = fakeExec({
      [`bunx@${BASELINE}`]: { ok: false, out: MAIN },
      [`bunx@${worktree}`]: { ok: false, out: `${MAIN}\n${introduced}` },
    });
    const r = tsc().run(ctxWith(exec, ["lib/other.ts"]));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe(
      "1 error(s) from `bunx tsc --noEmit` it introduced (baseline is 2)",
    );
    expect(r.detail).toEqual([
      "lib/untouched.ts: error TS2554: Expected 1 arguments, but got 2",
    ]);
  });

  it("DOES block on a second copy of an existing error", () => {
    const dup = MAIN.split("\n")[0] as string;
    const { exec } = fakeExec({
      [`bunx@${BASELINE}`]: { ok: false, out: MAIN },
      [`bunx@${worktree}`]: { ok: false, out: `${MAIN}\n${dup}` },
    });
    const r = tsc().run(ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.detail).toEqual([
      "db/remote/queries.ts: error TS2345: Argument of type 'X'",
    ]);
  });

  it("passes when the slice fixed some of the baseline", () => {
    const fewer = MAIN.split("\n").slice(1).join("\n");
    const { exec } = fakeExec({
      [`bunx@${BASELINE}`]: { ok: false, out: MAIN },
      [`bunx@${worktree}`]: { ok: false, out: fewer },
    });
    expect(tsc().run(ctxWith(exec))).toMatchObject({ ok: true });
  });

  it("reports a non-zero exit with no matching lines as a crash, not a pass", () => {
    const { exec } = fakeExec({
      [`bunx@${BASELINE}`]: { ok: false, out: MAIN },
      [`bunx@${worktree}`]: {
        ok: false,
        out: "RangeError: Maximum call stack size exceeded",
      },
    });
    const r = tsc().run(ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toMatch(/did it crash/);
  });

  it("accepts a function matcher and survives a /g RegExp", () => {
    const out = "x error: one\ny error: two";
    const { exec } = fakeExec({
      [`mypy@${BASELINE}`]: { ok: false, out: "" },
      [`mypy@${worktree}`]: { ok: false, out },
    });
    const byFn = baselineDiff({
      cmd: ["mypy"],
      errorMatch: (l) => l.includes("error:"),
      normalize: (l) => l,
    }).run(ctxWith(exec));
    const byGlobal = baselineDiff({
      cmd: ["mypy"],
      errorMatch: /error:/g,
      normalize: (l) => l,
    }).run(ctxWith(exec));
    for (const r of [byFn, byGlobal]) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.detail).toHaveLength(2);
    }
  });
});

describe("runGates", () => {
  const clean = { ok: true, out: "" };
  const dirty = { ok: true, out: " M lib/a.ts\n?? lib/new.ts" };

  it("runs every gate in order and passes when all do", () => {
    const { exec, calls } = fakeExec({ git: clean });
    const r = runGates([exitCode(["one"]), exitCode(["two"])], ctxWith(exec));
    expect(r).toEqual({ ok: true, flaky: [], skipped: [] });
    expect(calls.map((c) => c.cmd[0])).toEqual([
      "git",
      "one",
      "git",
      "two",
      "git",
    ]);
  });

  it("stops at the first failing gate", () => {
    const { exec, calls } = fakeExec({
      git: clean,
      one: { ok: false, out: "" },
    });
    const r = runGates([exitCode(["one"]), exitCode(["two"])], ctxWith(exec));
    expect(r.ok).toBe(false);
    expect(calls.some((c) => c.cmd[0] === "two")).toBe(false);
  });

  it("fails closed when git status itself cannot run — an empty answer is not 'clean'", () => {
    const { exec, calls } = fakeExec({
      git: { ok: false, out: "fatal: not a git repository" },
    });
    const r = runGates([exitCode(["one"])], ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toMatch(/could not read the worktree's git status/);
    expect(calls.some((c) => c.cmd[0] === "one")).toBe(false);
  });

  it("refuses to start on a dirty worktree", () => {
    const { exec, calls } = fakeExec({ git: dirty });
    const r = runGates([exitCode(["one"])], ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toMatch(/dirty before any gate ran/);
    expect(calls.some((c) => c.cmd[0] === "one")).toBe(false);
  });

  it("fails a gate BY NAME when it modified the worktree, even if the gate itself passed", () => {
    // Clean going in; dirty after the first gate ran.
    let statusCalls = 0;
    const exec: Exec = (cmd, _cwd) => {
      if (cmd[0] === "git") return ++statusCalls === 1 ? clean : dirty;
      return { ok: true, out: "" };
    };
    const r = runGates(
      [exitCode(["bun", "run", "format"]), exitCode(["two"])],
      ctxWith(exec),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toMatch(
      /^gate `bun run format` modified the worktree — gates must be read-only/,
    );
    expect(r.detail).toEqual(["M lib/a.ts", "?? lib/new.ts"]);
  });
});

/**
 * `keepGoing`: what a session runs before it says it is stuck. On consumer-b's
 * Backend #197 the first gate was red, so that run said nothing about the suite,
 * and whoever decides a `--stuck` should not have to run it to find out.
 */
describe("runGates with keepGoing", () => {
  const clean = { ok: true, out: "" };
  const going = (exec: Exec): GateContext => ({
    ...ctxWith(exec),
    keepGoing: true,
  });
  const three = [exitCode(["one"]), exitCode(["two"]), exitCode(["three"])];
  const ran = (calls: Call[]) =>
    calls.map((c) => c.cmd[0]).filter((w) => w !== "git");

  it("goes on after a red gate and names every red one", () => {
    const { exec, calls } = fakeExec({
      git: clean,
      one: { ok: false, out: "bad one" },
      three: { ok: false, out: "bad three" },
    });
    const r = runGates(three, going(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(ran(calls)).toEqual(["one", "two", "three"]);
    expect(r.failures.map((f) => f.gate)).toEqual(["one", "three"]);
    expect(r.failures[1]?.detail).toEqual(["bad three"]);
  });

  it("keeps the first red gate as the run's result", () => {
    const { exec } = fakeExec({
      git: clean,
      one: { ok: false, out: "bad one" },
      two: { ok: false, out: "bad two" },
    });
    const r = runGates(three, going(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe("`one` failed");
    expect(r.detail).toEqual(["bad one"]);
    expect(r.output).toBe("bad one");
  });

  it("still passes when nothing is red, and has no failures to report", () => {
    const { exec } = fakeExec({ git: clean });
    expect(runGates(three, going(exec))).toEqual({
      ok: true,
      flaky: [],
      skipped: [],
    });
  });

  it("stops at once for a gate that wrote to the tree, and keeps what was red before it", () => {
    const dirty = { ok: true, out: " M lib/a.ts" };
    const seen: string[] = [];
    let statusCalls = 0;
    // Clean before the run and after `one`; dirty after `two`.
    const exec: Exec = (cmd) => {
      if (cmd[0] === "git") return ++statusCalls < 3 ? clean : dirty;
      seen.push(cmd[0] as string);
      return { ok: cmd[0] !== "one", out: "" };
    };
    const r = runGates(three, going(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(seen).toEqual(["one", "two"]);
    expect(r.why).toBe("`one` failed");
    expect(r.failures.map((f) => f.gate)).toEqual(["one", "two"]);
    expect(r.failures[1]?.why).toMatch(/^gate `two` modified the worktree/);
  });

  it("spends a gate's retries before it counts, then goes on", () => {
    const { exec, calls } = fakeExec({
      git: clean,
      one: { ok: false, out: "" },
    });
    const r = runGates(
      [exitCode(["one"], { retries: 1 }), exitCode(["two"])],
      going(exec),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(ran(calls)).toEqual(["one", "one", "two"]);
    expect(r.failures).toHaveLength(1);
    expect(r.why).toBe("`one` failed, and again on 1 retry");
  });

  it("is off by default: one failure, and the run stops there", () => {
    const { exec, calls } = fakeExec({
      git: clean,
      one: { ok: false, out: "" },
    });
    const r = runGates(three, ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(ran(calls)).toEqual(["one"]);
    expect(r.failures.map((f) => f.gate)).toEqual(["one"]);
  });
});

/**
 * `dirtyOk`: the run after a commit, where the session's next files are still
 * in progress. The state before is the reference; a gate is named only when it
 * changed that state.
 */
describe("runGates with dirtyOk", () => {
  const before = { ok: true, out: " M lib/wip.ts\n?? notes.md" };
  const lax = (exec: Exec): GateContext => ({
    ...ctxWith(exec),
    dirtyOk: true,
  });

  it("runs on a dirty tree, and passes when no gate changed it", () => {
    const { exec, calls } = fakeExec({ git: before });
    const r = runGates([exitCode(["one"]), exitCode(["two"])], lax(exec));
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c.cmd[0]).filter((w) => w !== "git")).toEqual([
      "one",
      "two",
    ]);
  });

  it("names a gate that wrote, by what it changed and nothing else", () => {
    let statusCalls = 0;
    const exec: Exec = (cmd) => {
      if (cmd[0] !== "git") return { ok: true, out: "" };
      return ++statusCalls === 1
        ? before
        : { ok: true, out: `${before.out}\n?? written.txt` };
    };
    const r = runGates([exitCode(["one"])], lax(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toMatch(/^gate `one` modified the worktree/);
    expect(r.detail).toEqual(["?? written.txt"]);
  });

  it("names a gate that undid a change in progress", () => {
    let statusCalls = 0;
    const exec: Exec = (cmd) => {
      if (cmd[0] !== "git") return { ok: true, out: "" };
      return ++statusCalls === 1 ? before : { ok: true, out: "?? notes.md" };
    };
    const r = runGates([exitCode(["one"])], lax(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.detail).toEqual(["M lib/wip.ts"]);
  });

  it("still refuses a dirty tree without it", () => {
    const { exec } = fakeExec({ git: before });
    const r = runGates([exitCode(["one"])], ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toMatch(/^worktree is dirty before any gate ran/);
  });
});

describe("atCommit", () => {
  it("is carried by the three local shapes, and absent unless asked for", () => {
    const re = /x/;
    const norm = (l: string) => l;
    expect(exitCode(["t"], { atCommit: true }).atCommit).toBe(true);
    expect(exitCodeOverFiles(["t"], { atCommit: true }).atCommit).toBe(true);
    expect(
      baselineDiff({
        cmd: ["t"],
        errorMatch: re,
        normalize: norm,
        atCommit: true,
      }).atCommit,
    ).toBe(true);
    expect(exitCode(["t"]).atCommit).toBeUndefined();
    expect(exitCode(["t"], { atCommit: false }).atCommit).toBeUndefined();
  });

  it("is carried by ciRuns too, so the config can refuse it there", () => {
    const g = ciRuns({ workflows: ["Tests"], atCommit: true });
    expect(g.landOnly).toBe(true);
    expect(g.atCommit).toBe(true);
  });
});

describe("runGates with onGateEnd", () => {
  const ends = (
    gates: Gate[],
    exec: Exec,
    extra: Partial<GateContext> = {},
  ) => {
    const seen: GateEnd[] = [];
    runGates(gates, {
      ...ctxWith(exec),
      ...extra,
      onGateEnd: (e) => seen.push(e),
    });
    return seen;
  };

  it("reports each gate as it ends, with its output, and not a skipped one", () => {
    const { exec } = fakeExec({
      one: { ok: true, out: "a\n12 passed" },
      two: { ok: true, out: "" },
    });
    const seen = ends(
      [
        exitCode(["one", "--all"]),
        exitCode(["native"], { when: ["ios/**"] }),
        exitCode(["two"]),
        { name: "no command", run: () => ({ ok: true }) },
      ],
      exec,
    );
    expect(seen.map((e) => ({ ...e, ms: 0 }))).toEqual([
      { gate: "one --all", ok: true, ms: 0, retry: 0, output: "a\n12 passed" },
      { gate: "two", ok: true, ms: 0, retry: 0, output: "" },
      { gate: "no command", ok: true, ms: 0, retry: 0 },
    ]);
    expect(seen.every((e) => e.ms >= 0)).toBe(true);
  });

  it("reports a gate that passes on a retry once, with the output that passed", () => {
    let runs = 0;
    const exec: Exec = (cmd) =>
      cmd[0] !== "test"
        ? { ok: true, out: "" }
        : ++runs === 1
          ? { ok: false, out: "timed out" }
          : { ok: true, out: "9 passed" };
    const seen = ends([exitCode(["test"], { retries: 1 })], exec);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ ok: true, retry: 1, output: "9 passed" });
  });

  it("reports a red gate, one that could not judge, and one that wrote", () => {
    const { exec } = fakeExec({ one: { ok: false, out: "boom" } });
    const seen = ends(
      [
        exitCode(["one"]),
        {
          name: "CI: Tests",
          run: () => ({ ok: false, why: "no minutes", unavailable: true }),
        },
      ],
      exec,
      { keepGoing: true },
    );
    expect(seen.map((e) => ({ ...e, ms: 0 }))).toEqual([
      { gate: "one", ok: false, ms: 0, retry: 0 },
      {
        gate: "CI: Tests",
        ok: false,
        ms: 0,
        retry: 0,
        note: "could not judge",
      },
    ]);

    let wrote = false;
    const writes: Exec = (cmd) => {
      if (cmd[0] === "git") return { ok: true, out: wrote ? " M a.ts" : "" };
      wrote = true;
      return { ok: true, out: "fixed 1 file" };
    };
    expect(ends([exitCode(["fmt"])], writes)).toMatchObject([
      { gate: "fmt", ok: false },
    ]);
  });

  it("says when a linter had no file to run on, and what debt a baseline has", () => {
    const { exec } = fakeExec({ tsc: { ok: false, out: "a.ts: error 1" } });
    const [lint, tsc] = ends(
      [
        exitCodeOverFiles(["lint"]),
        baselineDiff({
          cmd: ["tsc"],
          errorMatch: /error/,
          normalize: (l) => l,
        }),
      ],
      exec,
    );
    expect(lint?.note).toBe("not run, no changed file is left to check");
    expect(lint).not.toHaveProperty("output");
    expect(tsc?.note).toBe("1 known error(s), none new");
  });
});

describe("gateLine", () => {
  const end = (over: Partial<GateEnd> = {}): GateEnd => ({
    gate: "uv run pytest",
    ok: true,
    ms: 541_200,
    retry: 0,
    ...over,
  });

  it("has the name, the duration and the last line that is not empty", () => {
    expect(
      gateLine(end({ output: "....\n1423 passed in 541.20s\n  \n\n" })),
    ).toBe("✓ `uv run pytest` — 9m1s: 1423 passed in 541.20s");
  });

  it("says no output for a silent command, and nothing for a gate that runs none", () => {
    expect(gateLine(end({ ms: 412, output: " \n" }))).toBe(
      "✓ `uv run pytest` — 0.4s, no output",
    );
    expect(gateLine(end({ ms: 41_000 }))).toBe("✓ `uv run pytest` — 41s");
  });

  it("says which retry passed, and the gate's note", () => {
    expect(gateLine(end({ ms: 120_000, retry: 1, output: "ok" }))).toBe(
      "✓ `uv run pytest` — 2m, on retry 1: ok",
    );
    expect(gateLine(end({ ms: 0, note: "not run" }))).toBe(
      "✓ `uv run pytest` — 0.0s, not run",
    );
  });

  it("marks a red gate, without a last line", () => {
    expect(gateLine(end({ ok: false }))).toBe("✗ `uv run pytest` — 9m1s");
  });

  it("drops color codes and the earlier states of a redrawn line", () => {
    expect(
      gateLine(end({ output: "\u001b[32m10%\r100% done\u001b[39m\n" })),
    ).toBe("✓ `uv run pytest` — 9m1s: 100% done");
  });

  it("cuts a long last line and a long name, and keeps a name on one line", () => {
    const line = gateLine(end({ output: "x".repeat(500) }));
    expect(line.endsWith(`: ${"x".repeat(119)}…`)).toBe(true);
    expect(gateLabel(`bash -c ${"y".repeat(200)}`)).toHaveLength(82);
    expect(gateLabel("bash -c set -e\n  make test")).toBe(
      "`bash -c set -e make test`",
    );
  });
});

/**
 * `when`: a gate that judges one part of the tree runs only for a diff that
 * touches it. A native build is minutes; a slice that changed a locale file
 * should not wait for it, and should not be told it passed.
 */
describe("runGates with when", () => {
  const clean = { ok: true, out: "" };
  const native = exitCode(["native"], { when: ["ios/**", "scripts/*.swift"] });

  it("skips a gate whose paths the diff does not touch, and names it", () => {
    const { exec, calls } = fakeExec({ git: clean });
    const r = runGates(
      [exitCode(["test"]), native],
      ctxWith(exec, ["lib/a.ts", "ios.md"]),
    );
    expect(r).toEqual({ ok: true, flaky: [], skipped: ["native"] });
    expect(calls.some((c) => c.cmd[0] === "native")).toBe(false);
  });

  it("runs it when one changed file matches", () => {
    const { exec, calls } = fakeExec({
      git: clean,
      native: { ok: false, out: "build failed" },
    });
    const r = runGates(
      [native],
      ctxWith(exec, ["lib/a.ts", "ios/App/x.swift"]),
    );
    expect(r.ok).toBe(false);
    expect(r.skipped).toEqual([]);
    expect(calls.some((c) => c.cmd[0] === "native")).toBe(true);
  });

  it("`**` crosses directories and `*` stays in one", () => {
    expect(gateApplies(native, ["ios/a/b/c/x.swift"])).toBe(true);
    expect(gateApplies(native, ["scripts/encode.swift"])).toBe(true);
    expect(gateApplies(native, ["scripts/tools/encode.swift"])).toBe(false);
    expect(gateApplies(native, ["src/ios/x.swift"])).toBe(false);
  });

  it("a gate without when always runs, on every shape", () => {
    expect(gateApplies(exitCode(["test"]), [])).toBe(true);
    expect(gateApplies(exitCode(["test"]), ["anything"])).toBe(true);
    const shapes = [
      exitCodeOverFiles(["lint"], { when: ["ios/"] }),
      baselineDiff({
        cmd: ["tsc"],
        errorMatch: /error/,
        normalize: (l) => l,
        when: ["ios/"],
      }),
    ];
    for (const g of shapes) {
      expect(g.when).toEqual(["ios/"]);
      expect(gateApplies(g, ["ios/x.swift"])).toBe(true);
      expect(gateApplies(g, ["lib/x.ts"])).toBe(false);
    }
  });

  it("still checks the worktree is clean when every gate is skipped", () => {
    const { exec } = fakeExec({ git: { ok: true, out: " M lib/a.ts" } });
    const r = runGates([native], ctxWith(exec));
    expect(r.ok).toBe(false);
  });
});

/**
 * `retries`: a gate that is flaky under a wave's load may be re-run, and a
 * pass on a retry is reported rather than buried. Off by default, because
 * re-running a deterministic gate only doubles what a real failure costs.
 */
describe("runGates with a gate that could not judge", () => {
  const clean: Exec = () => ({ ok: true, out: "" });
  /** A gate like `ciRuns` when CI never started. */
  const unjudged = (runs: { n: number }): Gate => ({
    name: "CI: Tests",
    retries: 2,
    run: () => {
      runs.n += 1;
      return { ok: false, unavailable: true, why: "CI: `Tests` did not start" };
    },
  });

  it("does not retry it, and says the run could not judge", () => {
    const runs = { n: 0 };
    const r = runGates([unjudged(runs)], ctxWith(clean));
    expect(runs.n).toBe(1);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.unavailable).toBe(true);
    expect(r.why).toBe("CI: `Tests` did not start");
    expect(r.failures).toEqual([
      {
        gate: "CI: Tests",
        why: "CI: `Tests` did not start",
        unavailable: true,
      },
    ]);
  });

  it("is red, not unavailable, when another gate is red too", () => {
    const exec: Exec = (cmd) =>
      cmd[0] === "test"
        ? { ok: false, out: "1 failed" }
        : { ok: true, out: "" };
    const r = runGates([exitCode(["test"]), unjudged({ n: 0 })], {
      ...ctxWith(exec),
      keepGoing: true,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failures).toHaveLength(2);
    expect(r.unavailable).toBeUndefined();
  });
});

describe("runGates with retries", () => {
  const clean = { ok: true, out: "" };

  /** An exec where `test` fails its first `failures` calls, then passes. */
  const flakyTest = (failures: number) => {
    let calls = 0;
    const exec: Exec = (cmd) => {
      if (cmd[0] === "git") return clean;
      calls += 1;
      return calls <= failures
        ? { ok: false, out: "Test timed out in 5000ms" }
        : { ok: true, out: "" };
    };
    return { exec, calls: () => calls };
  };

  it("passes a gate that failed once and passed on its retry, and names it flaky", () => {
    const { exec, calls } = flakyTest(1);
    const r = runGates([exitCode(["test"], { retries: 1 })], ctxWith(exec));
    expect(r).toEqual({
      ok: true,
      flaky: [{ gate: "test", retry: 1 }],
      skipped: [],
    });
    expect(calls()).toBe(2);
  });

  it("fails the same gate without retries, running it once", () => {
    const { exec, calls } = flakyTest(1);
    const r = runGates([exitCode(["test"])], ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe("`test` failed");
    expect(r.flaky).toEqual([]);
    expect(calls()).toBe(1);
  });

  it("fails once the retries are spent, and says it was retried", () => {
    const { exec, calls } = flakyTest(3);
    const r = runGates([exitCode(["test"], { retries: 2 })], ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe("`test` failed, and again on 2 retries");
    expect(r.detail).toEqual(["Test timed out in 5000ms"]);
    expect(calls()).toBe(3);
  });

  it("does not re-run a gate that passed, and reports the retry that passed", () => {
    const { exec, calls } = flakyTest(2);
    const r = runGates(
      [exitCode(["test"], { retries: 3 }), exitCodeOverFiles(["lint"])],
      ctxWith(exec, []),
    );
    expect(r).toEqual({
      ok: true,
      flaky: [{ gate: "test", retry: 2 }],
      skipped: [],
    });
    expect(calls()).toBe(3);
  });

  it("checks for writes after every attempt, not only the last", () => {
    let status = 0;
    let runs = 0;
    const exec: Exec = (cmd) => {
      if (cmd[0] === "git") {
        status += 1;
        // Clean going in and after the first attempt; dirty after the retry.
        return status <= 2 ? clean : { ok: true, out: " M lib/a.ts" };
      }
      runs += 1;
      return { ok: runs > 1, out: "" };
    };
    const r = runGates([exitCode(["test"], { retries: 1 })], ctxWith(exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toMatch(/^gate `test` modified the worktree/);
  });

  it("is carried by every shape", () => {
    expect(exitCode(["a"], { retries: 1 }).retries).toBe(1);
    expect(exitCodeOverFiles(["a"], { retries: 1 }).retries).toBe(1);
    expect(
      baselineDiff({
        cmd: ["tsc"],
        errorMatch: /error/,
        normalize: (l) => l,
        retries: 1,
      }).retries,
    ).toBe(1);
    expect(exitCode(["a"]).retries).toBeUndefined();
  });
});

/**
 * `ciRuns`: CI on the slice's own SHA as a gate, ported from consumer-b's
 * backend, whose script had done this since its adoption. The world is
 * scripted: `gh run list` answers from a list in turn, and the sleep is a call
 * like any other, so a 45-minute wait is a count of calls and no clock.
 */
describe("ciRuns", () => {
  /** What `--gates` reads to skip it: a worktree with nothing pushed has no CI. */
  it("is a land-only gate, and the local shapes are not", () => {
    expect(ciRuns({ workflows: ["Tests"] }).landOnly).toBe(true);
    expect(exitCode(["true"]).landOnly).toBeUndefined();
    expect(exitCodeOverFiles(["true"]).landOnly).toBeUndefined();
    expect(
      baselineDiff({ cmd: ["true"], errorMatch: /x/, normalize: (l) => l })
        .landOnly,
    ).toBeUndefined();
  });

  /** What `azelf run --no-ci` prints as the run goes without. */
  it("carries covers onto the gate, and refuses an empty one", () => {
    expect(
      ciRuns({ workflows: ["Tests"], covers: " a clean install " }).covers,
    ).toBe("a clean install");
    expect(ciRuns({ workflows: ["Tests"] })).not.toHaveProperty("covers");
    expect(() => ciRuns({ workflows: ["Tests"], covers: "  " })).toThrow(
      "ciRuns: covers must say what this CI checks that the local gates do not — leave it out rather than empty",
    );
  });

  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const CI_REF = "refs/heads/azelf-ci/ticket-40-0123456789ab";
  const LIST = `gh run list -R acme/app --commit ${SHA} --limit 30 --json databaseId,name,status,conclusion,url`;

  type CiRun = {
    databaseId: number;
    name: string;
    status: string;
    conclusion: string;
    url: string;
  };
  const runOf =
    (status: string, conclusion: string) =>
    (databaseId: number, name: string): CiRun => ({
      databaseId,
      name,
      status,
      conclusion,
      url: `https://github.com/acme/app/actions/runs/${databaseId}`,
    });
  const green = runOf("completed", "success");
  const red = runOf("completed", "failure");
  const running = runOf("in_progress", "");

  /** One slice on `ticket/40`, an origin on GitHub, and `gh` answering `lists` in turn; the last repeats. */
  function ciWorld(o: {
    lists: (CiRun[] | { ok: false; out: string })[];
    branch?: string;
    origin?: string;
    push?: { ok: boolean; out: string };
    /** What the push answers in turn, before `push` takes over. */
    pushes?: { ok: boolean; out: string }[];
    /**
     * `gh run view <id> --json jobs`, per run id. A run not named here
     * started: it has a job with a step.
     */
    jobs?: Record<
      number,
      { databaseId: number; steps: unknown[] }[] | { ok: false; out: string }
    >;
    /** `gh api …/check-runs/<job id>/annotations`, per job id; `[]` when not named. */
    annotations?: Record<number, unknown[] | { ok: false; out: string }>;
  }) {
    const calls: Call[] = [];
    let listed = 0;
    let pushed = 0;
    const exec: Exec = (cmd, cwd) => {
      calls.push({ cmd, cwd });
      const line = cmd.join(" ");
      if (line === "git branch --show-current") {
        return { ok: true, out: `${o.branch ?? "ticket/40"}\n` };
      }
      if (line === "git rev-parse HEAD") return { ok: true, out: `${SHA}\n` };
      if (line === "git remote get-url origin") {
        return {
          ok: true,
          out: `${o.origin ?? "git@github.com:acme/app.git"}\n`,
        };
      }
      if (cmd[0] === "git" && cmd[1] === "push") {
        const deleting = (cmd.at(-1) ?? "").startsWith(":");
        // Deleting a branch that is not there fails, and the gate ignores it.
        if (deleting) return { ok: false, out: "remote ref does not exist" };
        return o.pushes?.[pushed++] ?? o.push ?? { ok: true, out: "" };
      }
      if (cmd[0] === "gh" && cmd[1] === "run" && cmd[2] === "view") {
        const id = Number(cmd[3]);
        const jobs = o.jobs?.[id] ?? [
          { databaseId: id * 10, steps: [{ name: "Set up job" }] },
        ];
        return Array.isArray(jobs)
          ? { ok: true, out: JSON.stringify({ jobs }) }
          : jobs;
      }
      if (cmd[0] === "gh" && cmd[1] === "api") {
        const job = Number(/check-runs\/(\d+)\//.exec(cmd.at(-1) ?? "")?.[1]);
        const notes = o.annotations?.[job] ?? [];
        // gh api prints its JSON without a newline at the end.
        return Array.isArray(notes)
          ? { ok: true, out: JSON.stringify(notes) }
          : notes;
      }
      if (cmd[0] === "gh") {
        const answer = o.lists[Math.min(listed++, o.lists.length - 1)];
        return Array.isArray(answer)
          ? { ok: true, out: JSON.stringify(answer) }
          : (answer as { ok: false; out: string });
      }
      return { ok: true, out: "" };
    };
    const lines = () => calls.map((c) => c.cmd.join(" "));
    const count = (prefix: string) =>
      lines().filter((l) => l.startsWith(prefix)).length;
    return { exec, calls, lines, count };
  }

  const gate = (opts: Partial<Parameters<typeof ciRuns>[0]> = {}) =>
    ciRuns({ workflows: ["Tests", "Docker-Gate"], ...opts });

  it("passes without a push when every workflow is already green on the SHA", () => {
    const w = ciWorld({
      lists: [[green(5, "Tests"), green(6, "Docker-Gate")]],
    });
    expect(gate().run(ctxWith(w.exec))).toEqual({ ok: true });
    expect(w.count("git push")).toBe(0);
    expect(w.count("sleep")).toBe(0);
  });

  it("pushes the SHA under a branch of its own, waits for every workflow, and deletes the branch", () => {
    const w = ciWorld({
      lists: [
        [],
        [running(11, "Tests")],
        [green(11, "Tests"), green(12, "Docker-Gate")],
      ],
    });
    expect(gate().run(ctxWith(w.exec))).toEqual({ ok: true });
    expect(w.lines()).toEqual([
      "git branch --show-current",
      "git rev-parse HEAD",
      "git remote get-url origin",
      LIST,
      `git push -q origin :${CI_REF}`,
      `git push -q origin HEAD:${CI_REF}`,
      "sleep 20",
      LIST,
      "sleep 20",
      LIST,
      `git push -q origin :${CI_REF}`,
    ]);
    expect(w.calls.every((c) => c.cwd === worktree)).toBe(true);
  });

  it("is named after its workflows", () => {
    expect(gate().name).toBe("CI: Tests, Docker-Gate");
  });

  it("fails on a workflow that did not succeed, names the run, and deletes the branch", () => {
    const w = ciWorld({
      lists: [[], [running(11, "Tests"), red(12, "Docker-Gate")]],
    });
    const r = gate({ hint: "see the run" }).run(ctxWith(w.exec));
    expect(r).toEqual({
      ok: false,
      why: "CI: `Docker-Gate` is failure on 0123456 (see the run)",
      detail: [
        "https://github.com/acme/app/actions/runs/12",
        `gh run list -R acme/app --commit ${SHA}`,
      ],
    });
    expect(w.lines().at(-1)).toBe(`git push -q origin :${CI_REF}`);
  });

  /**
   * consumer-b's Backend #246: the account was out of Actions minutes. Each
   * job ended after two seconds with no step, and the reason was only in the
   * job's annotation. Read as red, two green slices parked as "the gates are
   * red".
   */
  const BILLING =
    "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";

  it("does not call a run that never started red, and gives GitHub's reason", () => {
    const w = ciWorld({
      lists: [[], [red(11, "Tests"), red(12, "Docker-Gate")]],
      jobs: {
        11: [{ databaseId: 110, steps: [] }],
        12: [{ databaseId: 120, steps: [] }],
      },
      annotations: {
        110: [
          { path: ".github", annotation_level: "failure", message: BILLING },
        ],
      },
    });
    const r = gate({ hint: "the CI is not green" }).run(ctxWith(w.exec));
    expect(r).toEqual({
      ok: false,
      unavailable: true,
      why: `CI: \`Tests\`, \`Docker-Gate\` did not start on 0123456 — GitHub: "${BILLING}"`,
      detail: [
        "https://github.com/acme/app/actions/runs/11",
        "gh run view 11 -R acme/app",
      ],
    });
    expect(w.lines()).toContain("gh run view 11 -R acme/app --json jobs");
    expect(w.lines()).toContain(
      "gh api repos/acme/app/check-runs/110/annotations",
    );
    expect(w.lines().at(-1)).toBe(`git push -q origin :${CI_REF}`);
  });

  it("is red when one workflow started and failed, even beside one that never started", () => {
    const w = ciWorld({
      lists: [[], [red(11, "Tests"), red(12, "Docker-Gate")]],
      jobs: { 11: [{ databaseId: 110, steps: [] }] },
    });
    const r = gate().run(ctxWith(w.exec));
    expect(r).toEqual({
      ok: false,
      why: "CI: `Docker-Gate` is failure on 0123456",
      detail: [
        "https://github.com/acme/app/actions/runs/12",
        `gh run list -R acme/app --commit ${SHA}`,
      ],
    });
  });

  it("calls a startup failure unavailable without asking for its jobs", () => {
    const w = ciWorld({
      lists: [
        [],
        [
          runOf("completed", "startup_failure")(11, "Tests"),
          green(12, "Docker-Gate"),
        ],
      ],
    });
    const r = gate().run(ctxWith(w.exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.unavailable).toBe(true);
    expect(r.why).toBe(
      'CI: `Tests` did not start on 0123456 — GitHub: "GitHub could not start the workflow (startup_failure) — a workflow file error, or the account"',
    );
    expect(w.count("gh run view")).toBe(0);
  });

  it("says so in its own words when a job without a step has no annotation", () => {
    const w = ciWorld({
      lists: [
        [],
        [red(11, "Tests"), runOf("completed", "cancelled")(12, "Docker-Gate")],
      ],
      jobs: {
        11: [{ databaseId: 110, steps: [] }],
        12: [{ databaseId: 120, steps: [] }],
      },
    });
    const r = gate().run(ctxWith(w.exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.unavailable).toBe(true);
    expect(r.why).toBe(
      'CI: `Tests`, `Docker-Gate` did not start on 0123456 — GitHub: "no job ran a single step"',
    );
  });

  it("says a run cancelled before it started was cancelled", () => {
    const w = ciWorld({
      lists: [
        [],
        [
          runOf("completed", "cancelled")(11, "Tests"),
          green(12, "Docker-Gate"),
        ],
      ],
      jobs: { 11: [{ databaseId: 110, steps: [] }] },
    });
    const r = gate().run(ctxWith(w.exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toContain('GitHub: "it was cancelled before a job started"');
  });

  it("is red, as before, when the jobs of a failed run cannot be read", () => {
    const w = ciWorld({
      lists: [[], [red(11, "Tests"), green(12, "Docker-Gate")]],
      jobs: { 11: { ok: false, out: "HTTP 502: Bad Gateway" } },
    });
    const r = gate().run(ctxWith(w.exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.unavailable).toBeUndefined();
    expect(r.why).toBe("CI: `Tests` is failure on 0123456");
  });

  it("keeps the verdict and loses only the words when the annotation cannot be read", () => {
    const w = ciWorld({
      lists: [[], [red(11, "Tests"), green(12, "Docker-Gate")]],
      jobs: { 11: [{ databaseId: 110, steps: [] }] },
      annotations: { 110: { ok: false, out: "HTTP 502: Bad Gateway" } },
    });
    const r = gate().run(ctxWith(w.exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.unavailable).toBe(true);
    expect(r.why).toContain('GitHub: "no job ran a single step"');
  });

  it("asks a GitHub Enterprise host for the annotations through --hostname", () => {
    const w = ciWorld({
      origin: "git@ghe.acme.io:acme/app.git",
      lists: [[], [red(11, "Tests"), green(12, "Docker-Gate")]],
      jobs: { 11: [{ databaseId: 110, steps: [] }] },
    });
    gate().run(ctxWith(w.exec));
    expect(w.lines()).toContain(
      "gh api --hostname ghe.acme.io repos/acme/app/check-runs/110/annotations",
    );
  });

  it("does not count a run that finished before the push", () => {
    // A red `Tests` from an earlier attempt on the same SHA. The retry pushes
    // again, and only what that push starts decides.
    const before = [red(5, "Tests"), green(6, "Docker-Gate")];
    const w = ciWorld({
      lists: [
        before,
        before,
        [...before, running(11, "Tests")],
        [...before, green(11, "Tests"), green(12, "Docker-Gate")],
      ],
    });
    expect(gate().run(ctxWith(w.exec))).toEqual({ ok: true });
    expect(w.count("sleep")).toBe(3);
  });

  it("is red at the deadline, and says which workflow ran and which never started", () => {
    const w = ciWorld({ lists: [[], [running(11, "Tests")]] });
    const r = gate({ deadlineMinutes: 1, pollSeconds: 20 }).run(
      ctxWith(w.exec),
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe(
      "CI: not finished on 0123456 after 1 minute — `Tests` still running, `Docker-Gate` never started",
    );
    expect(r.detail).toEqual([
      `gh run list -R acme/app --commit ${SHA}`,
      "A workflow that never starts: check its name, and that it runs on a push to azelf-ci/**.",
    ]);
    expect(w.count("sleep 20")).toBe(3);
    expect(w.lines().at(-1)).toBe(`git push -q origin :${CI_REF}`);
  });

  it("fails without waiting when the push is refused", () => {
    const w = ciWorld({
      lists: [[]],
      push: { ok: false, out: "! [remote rejected] (permission denied)" },
    });
    const r = gate().run(ctxWith(w.exec));
    expect(r).toEqual({
      ok: false,
      why: "CI: the push of 0123456 to azelf-ci/ticket-40-0123456789ab was refused",
      detail: ["! [remote rejected] (permission denied)"],
    });
    expect(w.count("sleep")).toBe(0);
    expect(w.count("gh")).toBe(1);
  });

  const NO_ROUTE = {
    ok: false,
    out: "fatal: unable to access 'https://github.com/acme/app.git/': Failed to connect to github.com port 443: Can't assign requested address",
  };

  it("tries a push that failed on the network again, and goes on", () => {
    const w = ciWorld({
      lists: [[], [green(11, "Tests"), green(12, "Docker-Gate")]],
      pushes: [NO_ROUTE, { ok: true, out: "" }],
    });
    expect(gate().run(ctxWith(w.exec))).toEqual({ ok: true });
    expect(w.count(`git push -q origin HEAD:${CI_REF}`)).toBe(2);
    expect(w.count("sleep 2")).toBe(2); // the retry's, and the first poll's 20
  });

  it("says it could not reach origin when the retries run out, not that the push was refused", () => {
    const w = ciWorld({ lists: [[]], push: NO_ROUTE });
    const r = gate().run(ctxWith(w.exec));
    expect(r).toEqual({
      ok: false,
      why: "CI: could not reach origin to push 0123456 to azelf-ci/ticket-40-0123456789ab",
      detail: [NO_ROUTE.out],
    });
    expect(w.count(`git push -q origin HEAD:${CI_REF}`)).toBe(4);
    expect(w.lines().filter((l) => l.startsWith("sleep"))).toEqual([
      "sleep 2",
      "sleep 8",
      "sleep 20",
    ]);
  });

  it("does not retry a push origin refused", () => {
    const w = ciWorld({
      lists: [[]],
      push: { ok: false, out: "! [remote rejected] (permission denied)" },
    });
    gate().run(ctxWith(w.exec));
    expect(w.count(`git push -q origin HEAD:${CI_REF}`)).toBe(1);
  });

  it("tries the first look at the runs again when it failed on the network", () => {
    const w = ciWorld({
      lists: [
        { ok: false, out: "dial tcp: i/o timeout" },
        [green(5, "Tests"), green(6, "Docker-Gate")],
      ],
    });
    expect(gate().run(ctxWith(w.exec))).toEqual({ ok: true });
    expect(w.count("gh")).toBe(2);
    expect(w.count("git push")).toBe(0);
  });

  it("deletes a branch a killed run left behind before it pushes, so the push starts CI", () => {
    // A push of a branch already at this SHA changes nothing on GitHub, and
    // starts no workflow: the wait would end at the deadline, red.
    const w = ciWorld({
      lists: [[], [green(11, "Tests"), green(12, "Docker-Gate")]],
    });
    gate().run(ctxWith(w.exec));
    const pushes = w.lines().filter((l) => l.startsWith("git push"));
    expect(pushes.slice(0, 2)).toEqual([
      `git push -q origin :${CI_REF}`,
      `git push -q origin HEAD:${CI_REF}`,
    ]);
  });

  it("refuses a detached HEAD, before it asks GitHub anything", () => {
    const w = ciWorld({ lists: [[]], branch: "" });
    const r = gate().run(ctxWith(w.exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toMatch(/^CI: the worktree is on a detached HEAD/);
    expect(w.count("gh")).toBe(0);
    expect(w.count("git push")).toBe(0);
  });

  it("refuses an origin that is not on GitHub", () => {
    const w = ciWorld({ lists: [[]], origin: "/srv/git/app.git" });
    const r = gate().run(ctxWith(w.exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why).toBe(
      "CI: origin is not a GitHub repository (/srv/git/app.git) — ciRuns reads GitHub Actions through gh",
    );
    expect(w.count("gh")).toBe(0);
  });

  it("fails at once when gh cannot list the runs before the push", () => {
    const w = ciWorld({
      lists: [
        {
          ok: false,
          out: "To get started with GitHub CLI, please run:  gh auth login",
        },
      ],
    });
    const r = gate().run(ctxWith(w.exec));
    expect(r).toEqual({
      ok: false,
      why: "CI: gh could not list the runs on 0123456",
      detail: ["To get started with GitHub CLI, please run:  gh auth login"],
    });
    expect(w.count("git push")).toBe(0);
  });

  it("keeps waiting through a gh call that fails during the wait", () => {
    const w = ciWorld({
      lists: [
        [],
        { ok: false, out: "HTTP 502: Bad Gateway" },
        [green(11, "Tests"), green(12, "Docker-Gate")],
      ],
    });
    expect(gate().run(ctxWith(w.exec))).toEqual({ ok: true });
  });

  it("names the last gh failure when the deadline passes", () => {
    const w = ciWorld({
      lists: [[], { ok: false, out: "HTTP 502: Bad Gateway" }],
    });
    const r = gate({ deadlineMinutes: 1 }).run(ctxWith(w.exec));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.detail).toContain(
      "The last look at the runs failed: HTTP 502: Bad Gateway",
    );
  });

  it("reads gh's answer past a warning on stderr", () => {
    const w = ciWorld({ lists: [] });
    const exec: Exec = (cmd, cwd) =>
      cmd[0] === "gh"
        ? {
            ok: true,
            out: `warning: something about gh\n${JSON.stringify([
              green(5, "Tests"),
              green(6, "Docker-Gate"),
            ])}`,
          }
        : w.exec(cmd, cwd);
    expect(gate().run(ctxWith(exec))).toEqual({ ok: true });
  });

  /** A context whose `log` collects what the gate says while it waits. */
  const heard = (exec: Exec) => {
    const said: string[] = [];
    const ctx = { ...ctxWith(exec), log: (line: string) => said.push(line) };
    return { ctx, said };
  };

  it("says the push, then each change in the workflows, and not every look", () => {
    const w = ciWorld({
      lists: [
        [],
        [],
        [running(11, "Tests")],
        [running(11, "Tests")],
        [running(11, "Tests"), green(12, "Docker-Gate")],
        [green(11, "Tests"), green(12, "Docker-Gate")],
      ],
    });
    const { ctx, said } = heard(w.exec);
    expect(gate().run(ctx)).toEqual({ ok: true });
    expect(said).toEqual([
      "CI: pushed 0123456 as azelf-ci/ticket-40-0123456789ab — waiting for `Tests`, `Docker-Gate`, at most 45 minutes",
      "CI: `Tests` running, `Docker-Gate` not started (after 40s)",
      "CI: `Tests` running, `Docker-Gate` passed (after 1m20s)",
    ]);
  });

  it("says a failed look once, and the workflows again when gh answers", () => {
    const w = ciWorld({
      lists: [
        [],
        { ok: false, out: "HTTP 502: Bad Gateway" },
        { ok: false, out: "HTTP 502: Bad Gateway" },
        [running(11, "Tests")],
        [green(11, "Tests"), green(12, "Docker-Gate")],
      ],
    });
    const { ctx, said } = heard(w.exec);
    expect(gate().run(ctx)).toEqual({ ok: true });
    expect(said.slice(1)).toEqual([
      "CI: gh could not list the runs — looking again (after 20s)",
      "CI: `Tests` running, `Docker-Gate` not started (after 1m)",
    ]);
  });

  it("says nothing when there is nothing to wait for", () => {
    const w = ciWorld({
      lists: [[green(5, "Tests"), green(6, "Docker-Gate")]],
    });
    const { ctx, said } = heard(w.exec);
    expect(gate().run(ctx)).toEqual({ ok: true });
    expect(said).toEqual([]);
  });

  it("is refused when it is built with no workflow, an empty name, or an interval that is not positive", () => {
    expect(() => ciRuns({ workflows: [] })).toThrow(/at least one workflow/);
    expect(() => ciRuns({ workflows: ["Tests", ""] })).toThrow(
      /at least one workflow/,
    );
    expect(() => ciRuns({ workflows: ["Tests"], deadlineMinutes: 0 })).toThrow(
      /deadlineMinutes/,
    );
    expect(() => ciRuns({ workflows: ["Tests"], pollSeconds: -1 })).toThrow(
      /pollSeconds/,
    );
  });

  it("carries retries and when like every shape", () => {
    const g = gate({ retries: 1, when: ["app/**"] });
    expect(g.retries).toBe(1);
    expect(g.when).toEqual(["app/**"]);
  });
});

describe("ghRepoOf", () => {
  it.each([
    ["git@github.com:acme/app.git", "acme/app"],
    ["https://github.com/acme/app", "acme/app"],
    ["https://github.com/acme/app.git/", "acme/app"],
    ["ssh://git@github.com:22/acme/app.git", "acme/app"],
    ["https://x-access-token:t0k@github.com/acme/app.git", "acme/app"],
    ["git@ghe.example.com:acme/app.git", "ghe.example.com/acme/app"],
    ["/srv/git/app.git", null],
    ["file:///srv/git/app.git", null],
    ["", null],
  ])("%s → %s", (url, repo) => {
    expect(ghRepoOf(url)).toBe(repo);
  });
});

/**
 * The same gate against a real git remote, under runGates. Only `gh` is
 * faked, by a script on PATH: the pushes and the deletion are git's own, and
 * runGates' read-only check sees the worktree after them.
 */
describe("ciRuns against a real remote", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "slice-ci-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("pushes the branch for CI, deletes it after, and leaves the worktree clean", () => {
    const bare = join(root, "origin.git");
    const wt = join(root, "wt");
    const bin = join(root, "bin");
    git(root, "init", "-q", "--bare", bare);
    git(root, "init", "-q", "-b", "main", wt);
    writeFileSync(join(wt, "a.txt"), "a\n");
    git(wt, "add", "a.txt");
    git(wt, "commit", "-q", "-m", "a");
    git(wt, "switch", "-q", "-c", "ticket/40");
    // origin reads as GitHub, and pushes go to the bare repo.
    git(wt, "remote", "add", "origin", "https://github.com/acme/app");
    git(
      wt,
      "config",
      `url.${bare}.pushInsteadOf`,
      "https://github.com/acme/app",
    );
    const sha = git(wt, "rev-parse", "HEAD");

    // The first look is before the push and finds nothing; every later one
    // finds Tests green. Each records what branches origin has at that moment.
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
echo "$*" >> "${root}/gh-args"
git --git-dir="${bare}" for-each-ref --format='%(refname)' refs/heads/azelf-ci >> "${root}/refs-seen"
if [ -f "${root}/looked" ]; then
  echo '[{"databaseId":11,"name":"Tests","status":"completed","conclusion":"success","url":"u"}]'
else
  touch "${root}/looked"
  echo '[]'
fi
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const exec: Exec = (cmd, cwd) => {
      const r = spawnSync(cmd[0] as string, cmd.slice(1), {
        cwd,
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` };
    };

    const r = runGates([ciRuns({ workflows: ["Tests"], pollSeconds: 0.01 })], {
      worktree: wt,
      baselineDir: wt,
      changedFiles: ["a.txt"],
      exec,
    });

    expect(r).toEqual({ ok: true, flaky: [], skipped: [] });
    expect(readFileSync(join(root, "refs-seen"), "utf8")).toBe(
      `refs/heads/azelf-ci/ticket-40-${sha.slice(0, 12)}\n`,
    );
    expect(readFileSync(join(root, "gh-args"), "utf8")).toContain(
      `-R acme/app --commit ${sha}`,
    );
    expect(
      git(root, "--git-dir", bare, "for-each-ref", "refs/heads/azelf-ci"),
    ).toBe("");
    expect(git(wt, "for-each-ref", "refs/remotes/origin/azelf-ci")).toBe("");
  });
});
