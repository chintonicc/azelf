import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INSTALL_MANIFESTS,
  detectInstall,
  installFor,
  installName,
} from "@/scripts/slice-install";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  AZELF,
  type Consumer,
  endConsumer,
  git,
  makeConsumer,
  runDispatcher,
  shResult,
} from "./fixture";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "azelf-install-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const touch = (f: string) => writeFileSync(join(dir, f), "");

/**
 * The two repos that made `bun install` the wrong default: one without a
 * package.json (bun exits 1 and the prep died), one with package-lock.json
 * (bun wrote an untracked bun.lock and resolved differently from `npm ci`).
 */
describe("the lockfile decides", () => {
  it("installs nothing where there is no package.json, and says so", () => {
    touch("requirements.txt");
    expect(detectInstall(dir, "prep")).toEqual({
      argv: [],
      why: "no package.json — nothing to install",
    });
    expect(detectInstall(dir, "reinstall").argv).toEqual([]);
  });

  it.each([
    ["package-lock.json", ["npm", "ci"]],
    ["pnpm-lock.yaml", ["pnpm", "install", "--frozen-lockfile"]],
    ["yarn.lock", ["yarn", "install", "--frozen-lockfile"]],
  ])("reads %s as %j, the same in both phases", (lock, argv) => {
    touch("package.json");
    touch(lock);
    expect(detectInstall(dir, "prep")).toEqual({ argv, why: lock });
    expect(detectInstall(dir, "reinstall").argv).toEqual(argv);
  });

  /** bun 1.5.0's plain install rewrote a bun.lockb that matched. */
  it.each(["bun.lock", "bun.lockb"])(
    "freezes %s in both phases, with a way back at the prep only",
    (lock) => {
      touch("package.json");
      touch(lock);
      const argv = ["bun", "install", "--frozen-lockfile"];
      expect(detectInstall(dir, "prep")).toEqual({
        argv,
        why: lock,
        unfrozen: ["bun", "install"],
      });
      expect(detectInstall(dir, "reinstall")).toEqual({ argv, why: lock });
    },
  );

  it("falls back to bun for a package.json with no lockfile — the one tool azelf requires", () => {
    touch("package.json");
    // Frozen in both phases: with no lockfile it writes none, and the plain
    // form wrote an untracked bun.lock into the worktree.
    const prep = detectInstall(dir, "prep");
    expect(prep.argv).toEqual(["bun", "install", "--frozen-lockfile"]);
    expect(prep.why).toContain("without a lockfile");
    expect(detectInstall(dir, "reinstall").argv).toEqual(prep.argv);
  });

  it("prefers bun's lockfile when a checkout carries more than one", () => {
    touch("package.json");
    touch("package-lock.json");
    touch("bun.lock");
    expect(detectInstall(dir, "prep").why).toBe("bun.lock");
  });
});

describe("the config wins", () => {
  it("uses a configured command in both phases, as given", () => {
    touch("package.json");
    touch("bun.lock");
    const configured = ["npm", "ci", "--ignore-scripts"];
    for (const phase of ["prep", "reinstall"] as const) {
      expect(installFor(configured, dir, phase)).toEqual({
        argv: configured,
        why: "install in slice.config.ts",
      });
    }
  });

  it("treats [] as 'install nothing', not as 'decide for me'", () => {
    touch("package.json");
    touch("bun.lock");
    expect(installFor([], dir, "prep")).toEqual({
      argv: [],
      why: "install: [] in slice.config.ts",
    });
  });

  it("hands back a copy, so a caller cannot edit the config's array", () => {
    const configured = ["npm", "ci"];
    installFor(configured, dir, "prep").argv.push("--x");
    expect(configured).toEqual(["npm", "ci"]);
  });
});

describe("what makes an install stale", () => {
  it("names the manifest and every lockfile this module reads", () => {
    expect([...INSTALL_MANIFESTS].sort()).toEqual([
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "package.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ]);
  });

  it("names a command the way a message reads it", () => {
    expect(installName(["npm", "ci"])).toBe("npm ci");
  });
});

/**
 * A hung install held the dispatcher's whole round for 30 minutes on
 * consumer-a, and said nothing. The installs here are bash one-liners that log
 * each start and, when they hang, the pid of the child they hang on.
 */
describe("the time limit on the install", () => {
  let c: Consumer | undefined;
  afterEach(async () => {
    if (c) await endConsumer(c);
    c = undefined;
  });

  const starts = () => readFileSync(join(dir, "starts"), "utf8");
  const LOG = () => `echo start >> '${dir}/starts'`;
  /** Hangs on a child of its own, which is what a stalled postinstall is. */
  const HANG = () => `sleep 600 & echo $! > '${dir}/child'; wait`;
  const running = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const childPid = () => Number(readFileSync(join(dir, "child"), "utf8"));

  /** A consumer whose install is `script`; `limit` goes into its config. */
  const consumer = (script: string, limit = "") =>
    makeConsumer({
      remote: true,
      agent: ["true"],
      configExtra: `install: ${JSON.stringify([
        "bash",
        "-c",
        script,
      ])}, ${limit}`,
    });
  const prep = (fx: Consumer) =>
    shResult(fx.main, "./scripts/slice-session.sh 40 --prep-only");

  it("stops a hung install with its child, says so, and goes on when the retry works", () => {
    // Ten minutes, so a busy machine cannot run the second install into the
    // limit. The first one is not waited out: once the install hangs on its
    // child, the clock is moved on in steps too short to be a sleep, with a look
    // at each, and then its timer, and only that one, fires.
    c = consumer(
      `${LOG()}; [ $(wc -l < '${dir}/starts') -gt 1 ] && exit 0; ${HANG()}`,
      "installTimeoutMinutes: 10,",
    );
    const preload = join(dir, "first-limit.ts");
    writeFileSync(
      preload,
      `import { existsSync, readFileSync } from "node:fs";
const child = ${JSON.stringify(join(dir, "child"))};
const real = globalThis.setTimeout;
const realInterval = globalThis.setInterval;
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
let look;
globalThis.setInterval = ((fn, ...rest) => {
  look ??= fn;
  return realInterval(fn, ...rest);
}) as typeof setInterval;
let first = process.argv[1]?.endsWith("slice-install-run.ts");
globalThis.setTimeout = ((fn, ms, ...args) => {
  if (!first || ms !== 600_000) return real(fn, ms, ...args);
  first = false;
  const poll = realInterval(() => {
    if (!existsSync(child) || !readFileSync(child, "utf8").trim()) return;
    clearInterval(poll);
    for (; ahead < 600_000; ahead += 4_000) look();
    fn();
  }, 20);
  return poll;
}) as typeof setTimeout;
`,
    );

    const r = shResult(
      c.main,
      `BUN_OPTIONS='--preload=${preload}' ./scripts/slice-session.sh 40 --prep-only`,
    );

    expect(r.out).toMatch(
      /warning: 'bash -c .*' was still running after 10 minutes \(installTimeoutMinutes\) — stopped it and its child processes, trying once more …/,
    );
    expect(r.out).toContain("✓ dependencies installed (bash -c ");
    expect(r.ok).toBe(true);
    expect(starts()).toBe("start\nstart\n");
    expect(running(childPid())).toBe(false);
    expect(existsSync(c.wt(40))).toBe(true);
  });

  it("fails the prep on the second timeout, and leaves no worktree", () => {
    c = consumer(HANG(), "installTimeoutMinutes: 0.02,");

    const r = runDispatcher(c, ["--once", "-y", "40"]);

    expect(r.out.match(/was still running after 0\.02 minutes/g)).toHaveLength(
      2,
    );
    expect(r.out).toContain(
      "stopped it and its child processes, for the second time",
    );
    expect(r.out).toContain("failed in the new worktree.");
    expect(r.out).toContain("! #40 failed to prep — skipping this round");
    expect(r.out).toContain("removed the half-prepped worktree for #40");
    expect(existsSync(c.wt(40))).toBe(false);
    expect(git(c.main, "worktree", "list")).not.toContain("ticket-40");
  });

  it("does not try an install again that failed by itself", () => {
    c = consumer(`${LOG()}; echo no such package >&2; exit 7`);

    const r = prep(c);

    expect(r.ok).toBe(false);
    expect(starts()).toBe("start\n");
    expect(r.out).toContain("no such package");
    expect(r.out).toContain("failed in the new worktree.");
    expect(r.out).not.toContain("still running");
  });

  it("says so in one line when the install cannot be started at all", () => {
    // A directory that is a file: `spawn` throws that, where a missing command
    // is an event.
    const file = join(dir, "a-file");
    writeFileSync(file, "");

    const r = shResult(
      AZELF,
      `bun scripts/slice-install-run.ts '${file}' 10 2 true`,
    );

    expect(r.code).toBe(127);
    expect(r.out).toMatch(
      /^error: 'true' could not be started: ENOTDIR: .*\n$/,
    );
  });

  it("sets no limit with 0", () => {
    c = consumer(`${LOG()}; sleep 2`, "installTimeoutMinutes: 0,");

    const r = prep(c);

    expect(r.out).not.toContain("still running");
    expect(r.ok).toBe(true);
    expect(starts()).toBe("start\n");
  });

  it("is 10 minutes when left out, and refuses what is not a number of minutes", () => {
    c = consumer("true");
    const limit = (fx: Consumer) =>
      shResult(
        fx.main,
        'source scripts/slice-config.sh; echo "limit $SLICE_INSTALL_TIMEOUT_MINUTES"',
      );
    expect(limit(c).out).toContain("limit 10\n");

    const config = join(c.main, "slice.config.ts");
    const text = readFileSync(config, "utf8");
    for (const bad of ["-1", "Number.NaN", "'10' as never"]) {
      writeFileSync(
        config,
        text.replace("install: [", `installTimeoutMinutes: ${bad}, install: [`),
      );
      const r = limit(c);
      expect(r.ok, bad).toBe(false);
      expect(r.out).toContain(
        "installTimeoutMinutes must be a number of minutes, 0 or more",
      );
    }
  });

  /**
   * SIGSTOP and SIGCONT stand in for the Mac's sleep, as in slicePar.test.ts: to
   * the runner and to the install's own process group, both.
   */
  describe("while the Mac sleeps", () => {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    async function asleep(script: string, limitMs: number, stopMs: number) {
      const p = spawn(
        "bun",
        [
          join(AZELF, "scripts", "slice-install-run.ts"),
          dir,
          String(limitMs / 60_000),
          "1",
          "bash",
          "-c",
          `echo $$ > pid.tmp; mv pid.tmp pid; ${script}`,
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      let err = "";
      p.stderr.on("data", (d) => {
        err += d;
      });
      const ended = new Promise((r) => p.on("close", r));
      const pid = join(dir, "pid");
      const end = Date.now() + WAIT_LIMIT_MS;
      while (!existsSync(pid)) {
        if (Date.now() > end) throw new Error("the install never started");
        await pause(20);
      }
      const all = [p.pid as number, -Number(readFileSync(pid, "utf8"))];
      try {
        for (const at of all) process.kill(at, "SIGSTOP");
        await pause(stopMs);
        touch("go");
        for (const at of all) process.kill(at, "SIGCONT");
        return { code: await ended, err };
      } finally {
        for (const at of all) {
          try {
            process.kill(at, "SIGKILL");
          } catch {
            // It has ended, as it should have.
          }
        }
      }
    }

    it("a sleep longer than the limit does not end the install", async () => {
      const r = await asleep(
        "until [ -f go ]; do sleep 0.1; done; sleep 1",
        9_000,
        10_000,
      );
      expect(r).toEqual({ code: 0, err: "" });
    });

    it("one that hangs is still stopped at the limit after a sleep", async () => {
      const r = await asleep(HANG(), 3_000, 7_000);
      expect(r.code).toBe(124);
      expect(r.err).toContain("was still running after 0.05 minutes");
      expect(running(childPid())).toBe(false);
    });
  });

  /**
   * The install leads a process group of its own, so the terminal's Ctrl-C no
   * longer reaches it. The child here ignores the signal, as well.
   */
  it("takes the install with it when it is stopped itself, and ends of the same signal", async () => {
    const p = spawn(
      "bun",
      [
        join(AZELF, "scripts", "slice-install-run.ts"),
        dir,
        "10",
        "2",
        "bash",
        "-c",
        `trap '' INT; ${LOG()}; ${HANG()}`,
      ],
      { stdio: "ignore" },
    );
    const ended = new Promise((r) => p.on("exit", (_, signal) => r(signal)));
    const end = Date.now() + WAIT_LIMIT_MS;
    const child = join(dir, "child");
    while (!existsSync(child) || !readFileSync(child, "utf8").trim()) {
      if (Date.now() > end) throw new Error("the install never started");
      await new Promise((r) => setTimeout(r, 50));
    }

    p.kill("SIGINT");

    expect(await ended).toBe("SIGINT");
    expect(running(childPid())).toBe(false);
    expect(starts()).toBe("start\n");
  });
});
