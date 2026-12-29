import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  AZELF,
  type Consumer,
  type Dispatcher,
  commitIn,
  fakeSession,
  git,
  idleProcess,
  makeConsumer,
  ownedBy,
  startDispatcher,
} from "./fixture";
import { endAfterEach, sessions } from "./runFixture";

/**
 * Under --auto, commits with a clean tree and no session read as a finished ticket.
 * Four ways in which they were half of one, and landed.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

const ARGS = ["--auto", "-y", "--no-review", "--interval", "0.5"];
const PART = (n: number) =>
  `echo ${n} > part${n}.txt; git add part${n}.txt; git commit -qm "feat: part ${n}"`;

const subjects = (fx: Consumer, ref = "main") =>
  git(fx.main, "log", "--format=%s", ref).split("\n");

async function until(what: string, ok: () => boolean) {
  const end = Date.now() + WAIT_LIMIT_MS;
  while (!ok()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}:\n${d?.output()}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Every round says its line, so that `rounds` can count them. */
const HEARTBEAT = { SLICE_HEARTBEAT_SECONDS: "0" };
async function rounds(more: number) {
  const seen = () => d?.output().match(/\[round \d+\] \d+ running/g) ?? [];
  const before = seen().length;
  await until(`${more} more rounds`, () => seen().length >= before + more);
}

/** A person starts #40 in a terminal of their own. */
function byHand(fx: Consumer): ChildProcess {
  return ownedBy(
    fx,
    spawn("./scripts/slice-session.sh", ["40"], {
      cwd: fx.main,
      stdio: "ignore",
    }),
  );
}
const isLive = (fx: Consumer, s: ChildProcess) => {
  const marker = join(fx.wt(40), ".slice-live");
  return (
    existsSync(marker) && readFileSync(marker, "utf8").trim() === `${s.pid}`
  );
};

describe("an agent that crashes in the middle of its work", () => {
  it.each([
    ["ends with 1 after its first seconds", "exit 1"],
    ["is killed", "kill -KILL $$"],
  ])("and %s is started again, not landed", async (_, ending) => {
    c = makeConsumer({
      remote: true,
      launch: true,
      startingGraceMs: 500,
      agent: [
        "bash",
        "-c",
        `[ -e part1.txt ] || { ${PART(1)}; ${ending}; }
git log --format=%s main > ../main-then; git log --format=%s > ../branch-then
${PART(2)}; ./scripts/slice-done.sh`,
        "agent",
      ],
    });
    const fx = c;
    d = startDispatcher(fx, [...ARGS, "40"], {
      env: { SLICE_UP_AFTER_SECONDS: "0" },
    });
    await d.until("plan complete");

    const then = (f: string) => readFileSync(join(fx.root, f), "utf8");
    expect(then("main-then")).not.toContain("feat");
    expect(then("branch-then")).toContain("feat: part 1");
    // It came up, so it is no failed start.
    expect(d.output()).not.toContain("never came up");
    expect(d.output().split("landing #40").length - 1).toBe(1);
    expect(subjects(fx).slice(0, 2)).toEqual(["feat: part 2", "feat: part 1"]);
  });
});

describe("a branch with commits and no worktree", () => {
  /** Only the prep works. */
  const breakSession = (fx: Consumer) => {
    writeFileSync(
      join(fx.main, "scripts", "slice-session.sh"),
      `#!/usr/bin/env bash
[[ " $* " == *" --prep-only "* ]] || { echo "error: broken" >&2; exit 1; }
exec "${join(AZELF, "scripts", "slice-session.sh")}" "$@"
`,
    );
    git(fx.main, "commit", "-qam", "break the session");
  };

  it.each([
    ["whose start fails", true, {}],
    [
      "whose tab never opens",
      false,
      {
        configExtra:
          'launcher: { name: "deaf", starts: "command", startingGraceMs: 300, problem: () => null, open: (ss) => ss.map((s) => `started ${s.ref}`) },',
      },
    ],
  ])("%s is parked, not landed", async (_, broken, opts) => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      startingGraceMs: 300,
      ...(broken ? { launch: true } : {}),
      ...opts,
    });
    const fx = c;
    commitIn(fx.wt(40), "part1.txt", "1\n", "feat: part 1");
    git(fx.main, "worktree", "remove", "--force", fx.wt(40));
    if (broken) breakSession(fx);
    d = startDispatcher(fx, [...ARGS, "40"]);
    expect(await d.exited).toBe(1);

    expect(d.output()).toContain("✗ #40 is not started again");
    expect(d.output()).not.toContain("landing #40");
    expect(subjects(fx)).not.toContain("feat: part 1");
    expect(subjects(fx, "ticket/40")[0]).toBe("feat: part 1");
  });
});

describe("a session started by hand in a slice that is marked done", () => {
  const setup = (agent: string) => {
    c = makeConsumer({
      worktrees: [40, 41],
      remote: true,
      launch: true,
      agent: ["bash", "-c", agent, "agent"],
      gate: ["bash", "-c", "touch ../gate; [ -e ok.txt ]"],
    });
    const fx = c;
    // Keeps the run going while #40 is parked.
    sessions.push(fakeSession(fx, 41));
    commitIn(fx.wt(40), "part1.txt", "1\n", "feat: part 1");
    writeFileSync(
      join(fx.wt(40), ".slice-ready-to-land"),
      `\n${git(fx.wt(40), "rev-parse", "HEAD")}\n\nThe first report.\n`,
    );
    return fx;
  };

  it("is not landed under it, and lands once that session is done", async () => {
    const fx = setup(
      `echo ok > ok.txt; git add ok.txt; git commit -qm "feat: ok"; touch ../committed
until [ -e ../go ]; do sleep 0.1; done; ${PART(2)}; ./scripts/slice-done.sh`,
    );
    d = startDispatcher(fx, [...ARGS, "--max", "2", "40", "41"], {
      env: HEARTBEAT,
    });
    await d.until("#40 did not land");

    const s = byHand(fx);
    await until("its first commit", () =>
      existsSync(join(fx.root, "committed")),
    );
    expect(existsSync(join(fx.wt(40), ".slice-ready-to-land"))).toBe(false);
    await rounds(3);
    expect(isLive(fx, s)).toBe(true);
    expect(subjects(fx)).not.toContain("feat: part 1");
    expect(subjects(fx, "ticket/40")).toContain("feat: part 1");

    writeFileSync(join(fx.root, "go"), "");
    await until("the land", () => subjects(fx).includes("feat: part 2"));
    await until("the close", () => existsSync(fx.closeFile));
    const closed = readFileSync(fx.closeFile, "utf8");
    expect(closed.split("The first report.").length - 1).toBe(1);
  });

  it("is not landed under it while its done marker is still there", async () => {
    const fx = setup("true");
    commitIn(fx.wt(40), "ok.txt", "ok\n", "feat: ok");
    sessions.push(fakeSession(fx, 40));
    d = startDispatcher(fx, [...ARGS, "--max", "2", "40", "41"], {
      env: HEARTBEAT,
    });
    await rounds(3);

    expect(d.output()).not.toContain("landing #40");
    expect(existsSync(join(fx.root, "gate"))).toBe(false);
    expect(subjects(fx)).not.toContain("feat: part 1");
  });

  it("stops a land whose gates were running when it started", async () => {
    const fx = setup("until [ -e ../go ]; do sleep 0.1; done");
    commitIn(fx.wt(40), "ok.txt", "ok\n", "feat: ok");
    // Green, but only once the session is there.
    writeFileSync(
      join(fx.main, "slice.config.ts"),
      readFileSync(join(fx.main, "slice.config.ts"), "utf8").replace(
        "touch ../gate;",
        "touch ../gate; until [ -e ../started ]; do sleep 0.1; done;",
      ),
    );
    git(fx.main, "commit", "-qam", "a slow gate");
    d = startDispatcher(fx, [...ARGS, "--max", "2", "40", "41"]);
    await until("the gate", () => existsSync(join(fx.root, "gate")));
    const s = byHand(fx);
    await until("the session", () => isLive(fx, s));
    writeFileSync(join(fx.root, "started"), "");

    await d.until(
      `#40 not landed — a session was started in it meanwhile (pid ${s.pid}). It lands when that one is done.`,
    );
    expect(subjects(fx)).not.toContain("feat: part 1");
    expect(isLive(fx, s)).toBe(true);
  });

  it("is still done, with one report, when the start fails before its agent", async () => {
    const fx = setup("true");
    commitIn(fx.wt(40), "ok.txt", "ok\n", "feat: ok");
    // An agent with no command is the last thing a start checks before the launch.
    const config = join(fx.main, "slice.config.ts");
    const works = readFileSync(config, "utf8");
    writeFileSync(
      config,
      works.replace(/sessionCommand: \[.*?\](?=[,} ])/s, "sessionCommand: []"),
    );
    expect(readFileSync(config, "utf8")).not.toBe(works);
    const s = byHand(fx);
    const code = await new Promise((r) => s.on("close", r));
    expect(code).not.toBe(0);
    expect(existsSync(join(fx.wt(40), ".slice-ready-to-land"))).toBe(true);
    writeFileSync(config, works);

    d = startDispatcher(fx, [...ARGS, "--max", "2", "40", "41"]);
    await until("the close", () => existsSync(fx.closeFile));
    const closed = readFileSync(fx.closeFile, "utf8");
    expect(closed.split("The first report.").length - 1).toBe(1);
  });
});

describe("a ticket started by hand while the run is in git worktree add for it", () => {
  it("keeps its worktree and its session, and is no failed start", async () => {
    const agent = idleProcess();
    c = makeConsumer({
      remote: true,
      launch: true,
      agent: [
        "bash",
        "-c",
        `${PART(1)}; touch ../committed; exec ${agent.command}`,
        "agent",
      ],
    });
    const fx = c;
    try {
      // `git worktree add` runs it last, with the worktree there and listed.
      const hooks = join(fx.main, ".git", "hooks");
      mkdirSync(hooks, { recursive: true });
      writeFileSync(
        join(hooks, "post-checkout"),
        `#!/usr/bin/env bash
[ -e "${fx.root}/in-add" ] && exit 0
touch "${fx.root}/in-add"
for ((i = 0; i < 600; i++)); do [ -e "${fx.wt(40)}/.slice-live" ] && exit 0; sleep 0.1; done
`,
        { mode: 0o755 },
      );
      d = startDispatcher(fx, [...ARGS, "40"]);
      await until("git worktree add", () =>
        existsSync(join(fx.root, "in-add")),
      );
      const s = byHand(fx);

      await d.until(
        `#40 was started by hand meanwhile (pid ${s.pid}) — leaving it to that session`,
      );
      await until("its commit", () => existsSync(join(fx.root, "committed")));
      rmSync(join(hooks, "post-checkout"));
      expect(d.output()).not.toContain("half-prepped");
      expect(d.output()).not.toContain("failed to prep");
      expect(isLive(fx, s)).toBe(true);
      expect(subjects(fx, "ticket/40")[0]).toBe("feat: part 1");
      expect(subjects(fx)).not.toContain("feat: part 1");
    } finally {
      agent.end();
    }
  });
});
