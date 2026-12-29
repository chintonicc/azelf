import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { lastStart } from "../../scripts/slice-start";
import {
  AZELF,
  type Consumer,
  type Dispatcher,
  commitIn,
  fakeSession,
  git,
  makeConsumer,
  sh,
  startDispatcher,
} from "./fixture";
import {
  azelfRelaunch,
  azelfRetry,
  endAfterEach,
  sessions,
} from "./runFixture";

/**
 * A session that ends before its agent is open. On 2026-12-29 a slice-session.sh
 * with an unbound variable got a new tab every two minutes, and the run printed
 * nothing but the starts.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

const ERROR = "error: slice.config.ts's agent has an empty sessionCommand.";
const COMMIT =
  'n=${PWD##*-}; echo a > a$n.txt; git add a$n.txt; git commit -qm "feat: $n"; ./scripts/slice-done.sh';

/**
 * #40's session is the real slice-session.sh, with a config that has no agent
 * command for it: the last thing it checks before it opens the agent, long after
 * its claim. Not at a prep, which the dispatcher runs itself. `starts` are the
 * launches that fail, counted from one, until `repair`.
 */
function breakStarts(fx: Consumer, starts: number[] | "all"): () => void {
  const broken = join(fx.root, "broken");
  const bin = join(fx.root, "bin");
  mkdirSync(bin);
  writeFileSync(broken, starts === "all" ? "" : `${starts.join("\n")}\n`);
  const bun = sh(fx.root, "command -v bun").trim();
  writeFileSync(
    join(bin, "bun"),
    `#!/usr/bin/env bash
"${bun}" "$@" || exit $?
case " $* " in *" --sh "*) echo "SLICE_AGENT_SESSION_CMD=()";; esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(fx.main, "scripts", "slice-session.sh"),
    `#!/usr/bin/env bash
if [ "$1" = 40 ] && [[ " $* " != *" --prep-only "* ]]; then
  echo x >> "${fx.root}/launches"
  n=$(grep -c x "${fx.root}/launches")
  if [ -e "${broken}" ] && { [ ! -s "${broken}" ] || grep -qx "$n" "${broken}"; }; then
    export PATH="${bin}:$PATH"
  fi
fi
exec "${join(AZELF, "scripts", "slice-session.sh")}" "$@"
`,
  );
  git(fx.main, "commit", "-qam", "break the starts");
  return () => rmSync(broken);
}

const launches = (fx: Consumer) =>
  readFileSync(join(fx.root, "launches"), "utf8").match(/x/g)?.length ?? 0;
const ARGS = ["--auto", "-y", "--no-review", "--interval", "0.5"];
const count = (text: string) => (d?.output() ?? "").split(text).length - 1;
const PARKED =
  "✗ #40 is not started again — no session came up in 3 starts in a row: slice-session.sh ended with exit code 1 before its agent was open. Look at its tab, or start it by hand, which shows the error: cd ";

describe("a session that never comes up", () => {
  it("is said before the next start, and parked after the third, and the next ticket gets its slot", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      agent: ["bash", "-c", COMMIT, "agent"],
    });
    const fx = c;
    breakStarts(fx, "all");
    d = startDispatcher(fx, [...ARGS, "--max", "1", "40", "41"]);
    await d.until("nothing can advance — every open slice is parked.");
    expect(await d.exited).toBe(1);

    const out = d.output();
    const at = (text: string, from = 0) => {
      const i = out.indexOf(text, from);
      expect(i, `${text} in:\n${out}`).toBeGreaterThanOrEqual(0);
      return i;
    };
    const first = at("started #40");
    const said = at(
      "never came up: #40 — launched via direct over 1s ago and slice-session.sh ended with exit code 1 before its agent was open (start 1 of 3 before it is parked). Check where it should have opened; it will be relaunched.",
    );
    const reason = at(`\n       ${ERROR}\n`, said);
    const second = at("started #40", first + 1);
    expect(said).toBeGreaterThan(first);
    expect(second).toBeGreaterThan(reason);
    const parked = at(PARKED, at("start 2 of 3"));
    at(`\n       ${ERROR}\n`, parked);
    at(
      "parked — started again when its branch moves, or now with: azelf retry 40",
      parked,
    );
    at("starting #41", parked);
    expect(launches(fx)).toBe(3);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: 41");
    expect(out).toContain("── parked (1) ──");
    // Nothing in it can be landed.
    expect(out).not.toContain("To land one without the review");
  });

  it("starts from zero again after a session that came up", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      // The second launch opens an agent that leaves at once, the fifth works.
      agent: [
        "bash",
        "-c",
        `[ "$(grep -c x ../launches)" -lt 5 ] || { ${COMMIT}; }`,
        "agent",
      ],
    });
    const fx = c;
    breakStarts(fx, [1, 3, 4]);
    d = startDispatcher(fx, [...ARGS, "40"]);
    await d.until("plan complete");

    expect(launches(fx)).toBe(5);
    expect(count("start 1 of 3")).toBe(2);
    expect(count("start 2 of 3")).toBe(1);
    expect(count("never came up")).toBe(3);
    expect(d.output()).not.toContain("is not started again");
  });

  it.each([
    ["manual()", 'name: "manual"', "ss.map((s) => `paste ${s.ref}`)"],
    [
      "a launcher that failed and had its commands printed",
      'name: "broken"',
      '{ throw new Error("no terminal"); }',
    ],
  ])("is never parked under %s", async (_, name, open) => {
    c = makeConsumer({
      remote: true,
      agent: ["true"],
      configExtra: `launcher: { ${name}, starts: "command", startingGraceMs: 300, problem: () => null, open: (ss) => ${open} },`,
    });
    d = startDispatcher(c, [...ARGS, "40"]);
    await d.until(/(never came up: #40[\s\S]*){5}/);

    expect(d.output()).toMatch(
      /never came up: #40 — launched via \w+ over 0s ago and no session has started\. Check where it should have opened; it will be relaunched\.\n/,
    );
    expect(d.output()).not.toContain("is not started again");
    expect(d.output()).not.toContain("parked");
  });

  it("starts again after azelf retry, azelf relaunch, and one started by hand", async () => {
    c = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      launch: true,
      startingGraceMs: 500,
      agent: ["bash", "-c", COMMIT, "agent"],
    });
    const fx = c;
    const repair = breakStarts(fx, "all");
    // Keeps the run going while #40 is parked.
    sessions.push(fakeSession(fx, 41));
    d = startDispatcher(fx, [...ARGS, "--max", "2", "40", "41"]);
    const parks = (n: number) =>
      d?.until(new RegExp(`(is not started again[\\s\\S]*){${n}}`));
    await parks(1);
    expect(launches(fx)).toBe(3);

    expect(azelfRetry(fx, "40").code).toBe(0);
    await d.until("#40: retry requested — taking it up again.");
    await parks(2);
    expect(launches(fx)).toBe(6);

    expect(azelfRelaunch(fx, "40").code).toBe(0);
    await d.until("#40: relaunch requested — opening a session.");
    await parks(3);
    expect(launches(fx)).toBe(9);

    repair();
    const byHand = d.output().match(/shows the error: (cd .*)/)?.[1] as string;
    expect(byHand).toBe(
      `cd ${fx.wt(40)} && ${fx.main}/scripts/slice-session.sh 40 --self-land`,
    );
    sh(fx.root, `${byHand} || [ $? -eq 86 ]`);
    await d.until("landing #40");
    // #41 alone: the land is over.
    await d.until("1 open — ");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: 40");
  });

  it("does not land the commits of a slice whose relaunch failed", async () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      launch: true,
      startingGraceMs: 500,
      agent: ["bash", "-c", COMMIT, "agent"],
    });
    const fx = c;
    breakStarts(fx, "all");
    commitIn(fx.wt(40), "half.txt", "half\n", "feat: half");
    writeFileSync(join(fx.wt(40), ".slice-interrupted"), "1\n");
    d = startDispatcher(fx, [...ARGS, "40"]);
    expect(await d.exited).toBe(1);

    expect(d.output()).toContain(PARKED);
    expect(d.output()).not.toContain("landing #40");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("break the starts");
  });
});

describe("an agent that ends with an error as soon as it is opened", () => {
  const PARK = "✗ #40 is not started again — no session came up in 3 starts";

  it("is reported with what it said, and parked, and the next ticket gets its slot", async () => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 1_000,
      // #40's alone fails, and is open long enough for a round to see its
      // session: that does not make it one that came up.
      agent: [
        "bash",
        "-c",
        `[ "\${PWD##*-}" != 40 ] || { echo x >> ../launches; echo "error: unknown option '--efort'" >&2; sleep 1.5; exit 1; }; ${COMMIT}`,
        "agent",
      ],
    });
    const fx = c;
    d = startDispatcher(fx, [...ARGS, "--max", "1", "40", "41"]);
    await d.until("nothing can advance — every open slice is parked.");
    expect(await d.exited).toBe(1);

    const out = d.output();
    const how = "its agent ended with exit code 1 as soon as it was opened";
    const text = "\n       error: unknown option '--efort'\n";
    const first = out.indexOf("started #40");
    const said = out.indexOf(`${how} (start 1 of 3`);
    const second = out.indexOf("started #40", first + 1);
    expect(said, out).toBeGreaterThan(first);
    expect(second, out).toBeGreaterThan(said);
    expect(out.slice(said, second)).toContain(text);
    const parked = out.indexOf(`${PARK} in a row: ${how}.`);
    expect(parked, out).toBeGreaterThan(out.indexOf("start 2 of 3"));
    expect(out.slice(parked)).toContain(text);
    expect(launches(fx)).toBe(3);
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: 41");
  });

  it("is the same for a wrapCommand that does not exist, and does not land the commits that are there", async () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      launch: true,
      startingGraceMs: 500,
      agent: ["bash", "-c", COMMIT, "agent"],
      configExtra: 'wrapCommand: ["no-such-wrapper", "--"],',
    });
    const fx = c;
    commitIn(fx.wt(40), "half.txt", "half\n", "feat: half");
    writeFileSync(join(fx.wt(40), ".slice-interrupted"), "relaunch\n");
    const before = git(fx.main, "log", "-1", "--format=%s");
    d = startDispatcher(fx, [...ARGS, "40"]);
    expect(await d.exited).toBe(1);

    const out = d.output();
    const how = "its agent's command could not be run (exit code 127)";
    expect(out).toContain(`${how} (start 1 of 3`);
    expect(out).toContain(`${PARK} in a row: ${how}.`);
    expect(out).toMatch(/is not started again[^\n]*\n {7}.*no-such-wrapper/);
    expect(out).not.toContain("landing #40");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe(before);
  });
});

/** What slice-session.sh leaves for the dispatcher, without one. */
describe("the record of a start", () => {
  const start = (fx: Consumer, bash = "bash") =>
    spawnSync(
      bash,
      [join(AZELF, "scripts", "slice-session.sh"), "40", "--self-land"],
      { cwd: fx.wt(40), encoding: "utf8" },
    );

  it("has a refusal made on purpose, which the tab shows as well", () => {
    c = makeConsumer({ worktrees: [40], agent: ["true"] });
    c.setTicket("40", { state: "closed" });
    const r = start(c);

    expect(r.status).toBe(1);
    expect(r.stderr).toContain("error: #40 is closed, not open.\n");
    expect(lastStart(c.wt(40))).toEqual({
      state: "failed",
      by: "script",
      code: 1,
      said: ["error: #40 is closed, not open."],
    });
    expect(existsSync(join(c.wt(40), ".slice-live"))).toBe(false);
  });

  it("has an error from before the config named the worktree", () => {
    c = makeConsumer({ worktrees: [40], agent: ["true"] });
    writeFileSync(join(c.main, "slice.config.ts"), "export default {};\n");
    const r = start(c);

    expect(r.status).not.toBe(0);
    const record = lastStart(c.wt(40));
    expect(record?.state).toBe("failed");
    expect(record?.state === "failed" && record.said.join("\n")).toContain(
      "slice.config.ts",
    );
  });

  it.runIf(existsSync("/bin/bash"))(
    "is the same from the system's bash, which is 3.2 on macOS",
    () => {
      c = makeConsumer({ worktrees: [40], agent: ["true"] });
      expect(start(c, "/bin/bash").status).toBe(86);
      expect(lastStart(c.wt(40))).toEqual({ state: "open" });

      c.setTicket("40", { state: "closed" });
      expect(start(c, "/bin/bash").status).toBe(1);
      expect(lastStart(c.wt(40))).toEqual({
        state: "failed",
        by: "script",
        code: 1,
        said: ["error: #40 is closed, not open."],
      });
    },
  );

  it("stays the open session's when a second start is refused", () => {
    c = makeConsumer({ worktrees: [40], agent: ["true"] });
    start(c);
    sessions.push(fakeSession(c, 40));
    const r = start(c);

    expect(r.stderr).toContain("a session is running in");
    expect(lastStart(c.wt(40))).toEqual({ state: "open" });
  });

  const withAgent = (what: string, configExtra = "") => {
    c = makeConsumer({
      worktrees: [40],
      agent: ["bash", "-c", what, "agent"],
      configExtra,
    });
    return c;
  };
  const interrupted = (fx: Consumer) =>
    existsSync(join(fx.wt(40), ".slice-interrupted"));

  it.runIf(existsSync("/bin/bash"))(
    "has the error of an agent that did not stay open, from the system's bash too",
    () => {
      const fx = withAgent("echo no such flag >&2; exit 255");
      expect(start(fx, "/bin/bash").status).toBe(255);
      expect(lastStart(fx.wt(40))).toEqual({
        state: "failed",
        by: "agent",
        code: 255,
        said: ["no such flag"],
      });
      expect(interrupted(fx)).toBe(true);
      expect(existsSync(join(fx.wt(40), ".slice-live"))).toBe(false);
    },
  );

  it.each([
    ["ended with 0", "exit 0"],
    ["was ended by a signal", "kill -TERM $$"],
    ["waits for the DB lock", "touch .slice-lock-wait; exit 1"],
    ["was relaunched", "echo relaunch > .slice-interrupted; exit 1"],
    ["said that its turn is over", "touch .slice-finished; exit 1"],
    [
      "is marked done",
      "git commit -q --allow-empty -m x; ./scripts/slice-done.sh; exit 1",
    ],
  ])("says that an agent came up that %s", (_, what) => {
    const fx = withAgent(what);
    start(fx);

    expect(lastStart(fx.wt(40))).toEqual({ state: "open" });
    // An end that azelf caused has its own mark, and one after slice-done.sh none.
    expect(interrupted(fx)).toBe(/relaunch|TERM|finished/.test(what));
    expect(existsSync(join(fx.wt(40), ".slice-ready-to-land"))).toBe(
      what.includes("slice-done"),
    );
  });

  it("says that an agent came up that was open for long enough", () => {
    const fx = withAgent("touch ../opened; exit 1");
    const bin = join(fx.root, "bin");
    mkdirSync(bin);
    // A minute goes by while the agent is open.
    writeFileSync(
      join(bin, "date"),
      `#!/bin/bash
if [ "$*" = +%s ] && [ -e "${fx.root}/opened" ]; then echo $(($(/bin/date +%s) + 60)); else exec /bin/date "$@"; fi
`,
      { mode: 0o755 },
    );
    const r = spawnSync(
      "bash",
      [join(AZELF, "scripts", "slice-session.sh"), "40", "--self-land"],
      {
        cwd: fx.wt(40),
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    );
    expect(r.status).toBe(1);
    expect(lastStart(fx.wt(40))).toEqual({ state: "open" });
    // It came up, and it did not finish.
    expect(interrupted(fx)).toBe(true);
  });

  it("does not say so while the agent has only just been opened", () => {
    const fx = withAgent(
      "cp $(git rev-parse --git-path azelf-start) ../record",
    );
    start(fx);
    const record = git(
      fx.wt(40),
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "azelf-start",
    );
    writeFileSync(record, readFileSync(join(fx.root, "record"), "utf8"));
    expect(lastStart(fx.wt(40))).toEqual({ state: "opening" });
    writeFileSync(record, `open ${Math.floor(Date.now() / 1000) - 6}\n`);
    expect(lastStart(fx.wt(40))).toEqual({ state: "open" });
  });

  // In a terminal the agent has its error output there itself, so what it said
  // can only be read off a tmux pane. macOS's `script` makes the terminal.
  it.runIf(process.platform === "darwin").each([
    ["reads the agent's error off its tmux pane", "[ -t 2 ] && exit 3", "", 3],
    [
      "has bash's error for a command that is not there",
      "exit 0",
      'wrapCommand: ["no-such-wrapper"],',
      127,
    ],
  ])("in a terminal, %s", (_, what, extra, code) => {
    const fx = withAgent(what, extra);
    const bin = join(fx.root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "tmux"),
      `#!/bin/bash
case "$1" in
  display-message) echo "/dev/$(ps -o tty= -p $$ | tr -d ' ')" ;;
  capture-pane) printf 'old\\n── launching fake ──\\n\\nno such flag\\n\\n' ;;
esac
`,
      { mode: 0o755 },
    );
    spawnSync(
      "script",
      [
        "-q",
        "/dev/null",
        "bash",
        join(AZELF, "scripts", "slice-session.sh"),
        "40",
        "--self-land",
      ],
      {
        cwd: fx.wt(40),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          TMUX_PANE: "%1",
        },
      },
    );
    const record = lastStart(fx.wt(40));
    expect(record).toMatchObject({ state: "failed", by: "agent", code });
    expect(record?.state === "failed" && record.said).toEqual([
      code === 127
        ? expect.stringContaining("no-such-wrapper: command not found")
        : "no such flag",
    ]);
  });
});
