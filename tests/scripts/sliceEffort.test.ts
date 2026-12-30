import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Effort, claude } from "../../scripts/slice-agent";
import {
  type Row,
  addRow,
  decideEffort,
  effortWords,
  freshlyKept,
  oneUp,
  raisedAfter,
  whence,
} from "../../scripts/slice-effort";
import { REVIEW_OPENING, tokensIn } from "../../scripts/slice-transcript";
import { AZELF, type Consumer, git, makeConsumer, shResult } from "./fixture";
import { usedTranscript } from "./transcripts";

/** `effort` in the config, up to the session's argv, and the record's parts. */

const dirs: string[] = [];
const newDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "azelf-effort-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

const bridge = (fx: Consumer) =>
  shResult(
    fx.main,
    `bun ${JSON.stringify(join(AZELF, "scripts", "slice-config.ts"))} --sh`,
  );

describe("effort in slice.config.ts", () => {
  /** `more` are raw lines of the config; it has no agent of its own then. */
  const refused = (more: string) => {
    const r = bridge(makeConsumer({ configExtra: more }));
    expect(r.ok).toBe(false);
    return r.out;
  };
  const AGENT = 'agent: custom({ name: "fake", sessionCommand: ["true"';

  it("is refused with a word that is no level, or none", () => {
    expect(refused('effort: { default: "hihg" as never },')).toContain(
      'effort.default is "hihg", which is no level — it must be one of low, medium, high, xhigh, max',
    );
    expect(
      refused('effort: { default: "high", review: "hihg" as never },'),
    ).toContain(
      'effort.review is "hihg", which is no level — it must be one of low, medium, high, xhigh, max, or left out for effort.default',
    );
    expect(refused("effort: {} as never,")).toContain(
      "effort must be { default: <level> }",
    );
    expect(refused('effort: "high" as never,')).toContain(
      "effort must be { default: <level> }",
    );
  });

  it("is refused beside an --effort in the session's flags, in both spellings", () => {
    for (const flag of ['"--effort", "high"', '"--effort=high"']) {
      expect(
        refused(
          `effort: { default: "high" }, ${AGENT}, ${flag}], effort: (l) => ["--effort", l] }),`,
        ),
      ).toContain("take --effort out of sessionFlags");
    }
  });

  it("is refused with an agent that cannot be told a level", () => {
    expect(refused(`effort: { default: "high" }, ${AGENT}] }),`)).toContain(
      "the agent fake has no effort(level)",
    );
  });

  it("is refused with choose, which is not built yet", () => {
    expect(
      refused('effort: { default: "high", choose: true } as never,'),
    ).toContain("effort.choose is not built yet");
  });

  it("goes with claude(), the agent of a config that names none", () => {
    const r = bridge(
      makeConsumer({ configExtra: 'effort: { default: "high" },' }),
    );
    expect(r.ok, r.out).toBe(true);
    expect(r.out).toContain("SLICE_EFFORT_DEFAULT='high'");
    expect(r.out).toContain("SLICE_EFFORT_FLAGS=('--effort' 'xhigh')");
  });
});

describe("the flags of claude", () => {
  const agent = claude({ which: () => true });

  it("carry the level into a review and a resolver before -p", () => {
    expect(agent.review("why", { readDirs: ["/a"], effort: "high" })).toEqual([
      "claude",
      "--add-dir",
      "/a",
      "--effort",
      "high",
      "-p",
      "--strict-mcp-config",
      "why",
    ]);
    expect(
      agent.resolve?.("fix", { commands: ["bun test"], effort: "high" }),
    ).toEqual([
      "claude",
      "--allowedTools",
      "Bash(bun test:*)",
      "--effort",
      "high",
      "-p",
      "--strict-mcp-config",
      "--permission-mode",
      "acceptEdits",
      "fix",
    ]);
  });

  it("are the ones they were without a level", () => {
    expect(agent.review("why", { readDirs: [] })).toEqual([
      "claude",
      "-p",
      "--strict-mcp-config",
      "why",
    ]);
    expect(agent.resolve?.("fix", { commands: [] })).toEqual([
      "claude",
      "-p",
      "--strict-mcp-config",
      "--permission-mode",
      "acceptEdits",
      "fix",
    ]);
  });
});

describe("which level", () => {
  const level = (...labels: string[]) =>
    decideEffort(effortWords(["ready", ...labels]), "high");

  it("is the default, one label, or the highest of two", () => {
    expect(level()).toEqual({ level: "high", from: "default", odd: null });
    expect(level("effort:low")).toEqual({
      level: "low",
      from: "label",
      odd: null,
    });
    expect(level("effort:max", "effort:medium")).toEqual({
      level: "max",
      from: "label",
      odd: "it carries effort:medium, effort:max, and the highest one counts",
    });
  });

  it("is the default for a word that is no level, and a level beside it counts", () => {
    expect(level("effort:hihg")).toEqual({
      level: "high",
      from: "default",
      odd: "effort:hihg names no level (they are low, medium, high, xhigh, max), so the default counts",
    });
    const both = level("effort:hihg", "effort:low");
    expect(both.level).toBe("low");
    expect(both.odd).toContain("effort:hihg names no level");
    expect(both.odd).not.toContain("the default counts");
  });

  it("goes one up after a BLOCK, to xhigh and no further, and max stays", () => {
    const ups: [Effort, Effort][] = [
      ["low", "medium"],
      ["medium", "high"],
      ["high", "xhigh"],
      ["xhigh", "xhigh"],
      ["max", "max"],
    ];
    for (const [from, to] of ups) expect(oneUp(from)).toBe(to);
  });

  it("goes up once per BLOCK, however often the slice is sent back for it", () => {
    const start = freshlyKept({ level: "medium", from: "label" });
    const once = raisedAfter(start, "## Attempt 1");
    expect(raisedAfter(once, "## Attempt 1")).toEqual(once);
    expect(once).toMatchObject({ first: "medium", level: "high", sentBack: 1 });
    const twice = raisedAfter(once, "## Attempt 2");
    expect(twice).toMatchObject({ level: "xhigh", sentBack: 2 });
    expect([start, once, twice].map(whence)).toEqual([
      "label",
      "raised after a BLOCK, from medium, the label",
      "raised after 2 BLOCKs, from medium, the label",
    ]);
  });
});

describe("slice-session.sh", () => {
  /** Runs the session script in a consumer with #40, and gives its agent's argv. */
  const session = (
    opts: Parameters<typeof makeConsumer>[0],
    args = "",
    before?: (fx: Consumer) => void,
  ) => {
    const fx = makeConsumer({
      worktrees: [40],
      agent: ["bash", "-c", 'printf "%s\\n" "${@:1:$#-1}" > ../argv', "agent"],
      ...opts,
    });
    before?.(fx);
    const r = shResult(fx.main, `./scripts/slice-session.sh 40 ${args}`);
    const argv = join(fx.root, "argv");
    return {
      fx,
      ...r,
      argv: existsSync(argv) ? readFileSync(argv, "utf8").trim() : null,
    };
  };
  const flags = (text: string) => (fx: Consumer) =>
    writeFileSync(join(fx.wt(40), ".slice-flags"), text);

  it("gives the agent the flags of the level, before the prompt", () => {
    const s = session({ effort: "high" }, "--effort low");
    expect(s.ok, s.out).toBe(true);
    expect(s.argv).toBe("--effort\nlow");
  });

  it("reads it from .slice-flags, for a launcher whose hook starts it", () => {
    expect(
      session({ effort: "high" }, "", flags("--self-land\n--effort medium\n"))
        .argv,
    ).toBe("--effort\nmedium");
    // One on the command line is not undone by a parked one.
    expect(
      session({ effort: "high" }, "--effort max", flags("--effort medium\n"))
        .argv,
    ).toBe("--effort\nmax");
  });

  it("parks it there at a prep for such a launcher", () => {
    const s = session(
      {
        effort: "high",
        configExtra:
          'launcher: { name: "hook", starts: "marker", startingGraceMs: 1000, problem: () => null, open: () => [] },',
      },
      "--self-land --effort xhigh --prep-only",
    );
    expect(s.ok, s.out).toBe(true);
    expect(readFileSync(join(s.fx.wt(40), ".slice-flags"), "utf8")).toBe(
      "--self-land\n--effort xhigh\n",
    );
  });

  it("started by hand, takes the ticket's label, and the same one the next time", () => {
    const s = session({ effort: "high" }, "", (fx) =>
      fx.setTicket("40", { labels: ["effort:low"] }),
    );
    expect(s.argv).toBe("--effort\nlow");

    s.fx.setTicket("40", { labels: [] });
    const again = shResult(s.fx.main, "./scripts/slice-session.sh 40");
    expect(again.out).toContain("effort: low");
    // The start time is the first session's.
    const start = git(
      s.fx.wt(40),
      "rev-parse",
      "--git-path",
      "azelf-first-start",
    );
    expect(readFileSync(start, "utf8")).toMatch(/^\d{10}\n$/);
  });

  it("refuses a word that is no level", () => {
    const s = session({ effort: "high" }, "--effort hihg");
    expect(s.code).toBe(64);
    expect(s.out).toContain("--effort takes low, medium, high, xhigh or max");
  });

  it("without effort in the config, gives none, whatever is asked, parked or labelled", () => {
    const s = session({}, "--effort low", (fx) => {
      flags("--effort medium\n")(fx);
      fx.setTicket("40", { labels: ["effort:low"] });
    });
    expect(s.ok, s.out).toBe(true);
    expect(s.argv).toBe("");
    expect(s.out).not.toContain("effort");
    for (const name of ["azelf-effort", "azelf-first-start"]) {
      expect(
        existsSync(git(s.fx.wt(40), "rev-parse", "--git-path", name)),
      ).toBe(false);
    }
  });
});

describe("the tokens of a slice", () => {
  const REVIEW = `${REVIEW_OPENING}: does it follow the standards?`;
  const write = (files: Record<string, string>) => {
    const dir = newDir();
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return dir;
  };
  const session = usedTranscript("cli", "Read .slice-ticket.md", [
    ["a", 100, 10, 5000],
    ["b", 200, 20, 6000],
  ]);
  const review = usedTranscript("sdk-cli", REVIEW, [["r", 7, 70, 900]]);

  it("are each answer once, without the cache's hits, apart for sessions and reviews", () => {
    const dir = write({
      "s1.jsonl": session,
      // Resumed: it repeats an answer of the one before.
      "s2.jsonl": usedTranscript("cli", "Read .slice-ticket.md", [
        ["b", 200, 20, 6000],
        ["c", 1, 3, 0],
      ]),
      "s1/subagents/agent-1.jsonl": usedTranscript("cli", "Look for x", [
        ["d", 1000, 2, 0],
      ]),
      "s1/tool-results/x.jsonl": "not a transcript\n",
      "r1.jsonl": review,
      "r2.jsonl": usedTranscript("sdk-cli", REVIEW, [["q", 3, 30, 0]]),
      "resolver.jsonl": usedTranscript("sdk-cli", "You are resolving", [
        ["x", 9999, 9999, 0],
      ]),
    });
    expect(tokensIn(dir)).toEqual({
      sessions: { output: 1301, input: 35 },
      reviews: { output: 10, input: 100 },
    });
  });

  it("are unknown where there is no transcript, or one that cannot be read", () => {
    expect(tokensIn(null)).toEqual({ sessions: null, reviews: null });
    expect(tokensIn(join(newDir(), "gone"))).toEqual({
      sessions: null,
      reviews: null,
    });
    expect(tokensIn(write({ "s.jsonl": session }))).toEqual({
      sessions: { output: 300, input: 30 },
      reviews: null,
    });
    // A sum without one of them would be too low, and look like a cheap ticket.
    expect(
      tokensIn(
        write({
          "s.jsonl": session,
          "t.jsonl": `${session}broken\n`,
          "r.jsonl": review,
        }),
      ),
    ).toEqual({ sessions: null, reviews: { output: 7, input: 70 } });
    // Whose it is cannot be said.
    expect(
      tokensIn(write({ "s.jsonl": session, "t.jsonl": "broken\n" })),
    ).toEqual({ sessions: null, reviews: null });
  });

  it("leave out a line that is still being written", () => {
    expect(
      tokensIn(write({ "s.jsonl": `${session}{"type":"assi` })).sessions,
    ).toEqual({ output: 300, input: 30 });
  });
});

describe("the record", () => {
  const row = (ticket: string, outcome: Row["outcome"], note: string): Row => ({
    ticket,
    outcome,
    cells: ["2026-12-29", ticket, outcome, note],
  });
  const read = (path: string) =>
    readFileSync(path, "utf8")
      .trimEnd()
      .split("\n")
      .map((l) => l.split("\t"));

  it("has one line per slice: a later one takes the place of a parked one", () => {
    const path = join(newDir(), "reviews", "effort.tsv");
    addRow(path, row("4", "parked", "a"));
    addRow(path, row("40", "parked", "b"));
    addRow(path, row("4", "parked", "c"));
    addRow(path, row("4", "landed", "d"));

    const [header, ...lines] = read(path);
    expect(header?.slice(0, 3)).toEqual(["date", "ticket", "outcome"]);
    expect(lines.map((l) => l.slice(1))).toEqual([
      ["40", "parked", "b"],
      ["4", "landed", "d"],
    ]);
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("keeps the line of a land when a later run only finishes that land", () => {
    const path = join(newDir(), "effort.tsv");
    addRow(path, row("4", "landed", "all of it"));
    addRow(path, row("4", "landed", ""), true);
    addRow(path, row("5", "landed", ""), true);
    expect(read(path).map((l) => l[1])).toEqual(["ticket", "4", "5"]);
    expect(read(path)[1]?.[3]).toBe("all of it");
  });
});
