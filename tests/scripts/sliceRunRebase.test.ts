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
import {
  type Consumer,
  type Dispatcher,
  asleepSession,
  azelfCli,
  commitIn,
  endConsumer,
  fakeSession,
  git,
  makeConsumer,
  runDispatcher,
  sh,
  shResult,
  startDispatcher,
} from "./fixture";
import { endAfterEach, rebaseInProgress, sessions } from "./runFixture";

/**
 * The rebase before a land, what the worktree needs after one, and the base it
 * goes onto.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/**
 * The worktree was installed when it was prepped; a base that changed its
 * dependencies since then leaves the gates running against the old ones.
 * The base's package.json gains a postinstall, and it and the gate write to
 * one log outside the worktree, so the order is visible.
 */
describe("a rebase that brings new dependencies", () => {
  const prep = (postinstall: string, configExtra?: string) => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      configExtra,
    });
    const log = join(c.root, "order.log");
    // Written after makeConsumer, because the gate needs the log's path.
    const config = join(c.main, "slice.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        "gates: []",
        `gates: [exitCode(["bash", "-c", "echo gate >> ${log}"])]`,
      ),
    );
    git(c.main, "commit", "-qam", "chore: a gate");
    git(c.main, "push", "-q", "origin", "main");
    git(c.wt(40), "rebase", "-q", "main");
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    return {
      log,
      postinstall: postinstall.replace("LOG", log),
    };
  };
  const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");

  it("installs once in the worktree, before the gates", () => {
    const { log, postinstall } = prep("echo install >> LOG");
    commitIn(
      c!.main,
      "package.json",
      JSON.stringify({ name: "fx", scripts: { postinstall } }),
      "chore: a dependency",
    );

    const r = runDispatcher(c!, [
      "--auto",
      "--once",
      "-y",
      "--no-review",
      "40",
    ]);

    expect(r.out).toContain(
      "#40: the rebase brought a new package.json — reinstalling in its worktree (bun install --frozen-lockfile) …",
    );
    expect(read(log)).toBe("install\ngate\n");
    expect(r.code).toBe(0);
    expect(git(c!.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("installs nothing when the base moved without a manifest", () => {
    const { log } = prep("");
    commitIn(c!.main, "b.txt", "b\n", "feat: b");

    const r = runDispatcher(c!, [
      "--auto",
      "--once",
      "-y",
      "--no-review",
      "40",
    ]);

    expect(r.out).toContain("#40 is behind main — rebasing before the gates");
    expect(r.out).not.toContain("reinstalling");
    expect(read(log)).toBe("gate\n");
    expect(r.code).toBe(0);
  });

  it("parks a slice whose install fails, and runs no gate", () => {
    const { log, postinstall } = prep("echo broken lockfile >&2; exit 1");
    commitIn(
      c!.main,
      "package.json",
      JSON.stringify({ name: "fx", scripts: { postinstall } }),
      "chore: a dependency",
    );

    const r = runDispatcher(c!, [
      "--auto",
      "--once",
      "-y",
      "--no-review",
      "40",
    ]);

    // The fixture has a package.json and no lockfile, so the install is bun's
    // frozen form, and the message names the command that ran.
    expect(r.out).toContain(
      "bun install --frozen-lockfile failed after the rebase (the lockfile may not match package.json) — run bun install --frozen-lockfile in the worktree, commit the lockfile if it changed, and azelf retry 40",
    );
    expect(r.out).toContain("broken lockfile");
    expect(read(log)).toBe("");
    expect(git(c!.main, "log", "-1", "--format=%s")).toBe(
      "chore: a dependency",
    );
  });

  /**
   * An npm repo: the base moves package-lock.json, and the worktree's lockfile
   * decides the command. `npm` is a fake on PATH that logs its argv, or fails,
   * so the test needs neither npm nor a registry.
   */
  const npmRepo = (npm: string, configExtra?: string) => {
    const { log } = prep("", configExtra);
    const bin = join(c!.root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "npm"),
      `#!/usr/bin/env bash\n${npm.replace("LOG", log)}\n`,
      { mode: 0o755 },
    );
    commitIn(c!.main, "package-lock.json", "{}\n", "chore: a lockfile");
    return { log, env: { PATH: `${bin}:${process.env.PATH}` } };
  };

  it("runs npm ci where the lockfile is npm's, before the gates", () => {
    const { log, env } = npmRepo('echo "npm $*" >> LOG');

    const r = runDispatcher(
      c!,
      ["--auto", "--once", "-y", "--no-review", "40"],
      { env },
    );

    expect(r.out).toContain(
      "#40: the rebase brought a new package-lock.json — reinstalling in its worktree (npm ci) …",
    );
    expect(read(log)).toBe("npm ci\ngate\n");
    expect(r.code).toBe(0);
    expect(git(c!.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("parks a slice whose npm ci fails, naming npm ci", () => {
    const { log, env } = npmRepo(
      "echo 'npm ERR! lockfile out of sync' >&2; exit 1",
    );

    const r = runDispatcher(
      c!,
      ["--auto", "--once", "-y", "--no-review", "40"],
      { env },
    );

    expect(r.out).toContain(
      "npm ci failed after the rebase (the lockfile may not match package.json) — run npm ci in the worktree, commit the lockfile if it changed, and azelf retry 40",
    );
    expect(r.out).not.toContain("bun install");
    expect(r.out).toContain("npm ERR! lockfile out of sync");
    expect(read(log)).toBe("");
    expect(git(c!.main, "log", "-1", "--format=%s")).toBe("chore: a lockfile");
  });

  it("parks a slice whose install hangs, after one limit, and runs no gate", () => {
    const { log, env } = npmRepo(
      "sleep 600 & wait",
      "installTimeoutMinutes: 0.02,",
    );

    const r = runDispatcher(
      c!,
      ["--auto", "--once", "-y", "--no-review", "40"],
      { env },
    );

    expect(
      r.out.match(/'npm ci' was still running after 0\.02 minutes/g),
    ).toHaveLength(1);
    expect(r.out).toContain(
      "npm ci was stopped after the rebase: still running after 0.02 minutes (installTimeoutMinutes) — run npm ci in the worktree, and azelf retry 40",
    );
    expect(read(log)).toBe("");
    expect(existsSync(c!.wt(40))).toBe(true);
    expect(git(c!.main, "log", "-1", "--format=%s")).toBe("chore: a lockfile");
  });

  it("installs nothing when the config says [], and lands", () => {
    const { log, postinstall } = prep("echo install >> LOG", "install: [],");
    commitIn(
      c!.main,
      "package.json",
      JSON.stringify({ name: "fx", scripts: { postinstall } }),
      "chore: a dependency",
    );

    const r = runDispatcher(c!, [
      "--auto",
      "--once",
      "-y",
      "--no-review",
      "40",
    ]);

    expect(r.out).toContain(
      "#40: the rebase brought a new package.json — no install step (install: [] in slice.config.ts)",
    );
    expect(read(log)).toBe("gate\n");
    expect(r.code).toBe(0);
    expect(git(c!.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });
});

/**
 * The same two steps when the session rebased its own slice, which is what
 * `slice-done.sh` tells it to do over a conflict. The merge base has moved
 * before the land then, and only the worktree's own record says that nothing
 * was installed or refreshed since. The log is outside the worktree, so it
 * shows how often each step ran, by whom, and before which gate run.
 */
describe("a rebase the session did itself", () => {
  const slice = (opts: { record?: boolean; install?: string } = {}) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
    });
    c = fx;
    const log = join(fx.root, "steps.log");
    const config = join(fx.main, "slice.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        "gates: []",
        `gates: [exitCode(["bash", "-c", "echo gate >> ${log}"])],
  install: ["bash", "-c", ${JSON.stringify(
    opts.install ?? `echo install >> ${log}`,
  )}],
  refresh: [{ when: ["gen/in.txt"], run: ["bash", "-c", "echo refresh >> ${log}; cat gen/in.txt gen/in.txt > gen/out.txt"], name: "regen" }]`,
      ),
    );
    mkdirSync(join(fx.main, "gen"));
    writeFileSync(join(fx.main, "gen", "in.txt"), "1\n");
    writeFileSync(join(fx.main, "gen", "out.txt"), "1\n1\n");
    git(fx.main, "add", "-A");
    git(fx.main, "commit", "-qm", "chore: a gate and a generated file");
    git(fx.main, "push", "-q", "origin", "main");
    git(fx.wt(40), "rebase", "-q", "main");
    if (opts.record !== false) {
      const p = azelfCli(fx, "provision", "40");
      expect(p.code, p.out).toBe(0);
    }
    rmSync(log, { force: true });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    return {
      fx,
      steps: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
    };
  };
  const manifest = (fx: Consumer, version: string) =>
    commitIn(
      fx.main,
      "package.json",
      JSON.stringify({ name: "fx", version }),
      `chore: ${version}`,
    );
  const input = (fx: Consumer, text: string) =>
    commitIn(fx.main, "gen/in.txt", `${text}\n`, `chore: in ${text}`);
  const rebase = (fx: Consumer) => git(fx.wt(40), "rebase", "-q", "main");
  const refresh = (fx: Consumer) =>
    shResult(fx.wt(40), "./scripts/slice-refresh.sh");
  const land = (fx: Consumer) => {
    const done = shResult(fx.wt(40), "./scripts/slice-done.sh");
    expect(done.code, done.out).toBe(0);
    return runDispatcher(fx, ["--auto", "--once", "-y", "--no-review", "40"]);
  };

  it("gets the reinstall at the land when the base brought a manifest", () => {
    const { fx, steps } = slice();
    manifest(fx, "2.0.0");
    rebase(fx);

    const r = land(fx);

    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("the rebase brought a new package.json");
    expect(steps()).toBe("install\ngate\n");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("feat: a");
  });

  it("gets the refresh at the land when the base brought a file a step matches", () => {
    const { fx, steps } = slice();
    input(fx, "2");
    rebase(fx);

    const r = land(fx);

    expect(r.code, r.out).toBe(0);
    expect(steps()).toBe("refresh\ngate\n");
    expect(readFileSync(join(fx.main, "gen/out.txt"), "utf8")).toBe("2\n2\n");
  });

  it("does nothing at the land without a record, as before there was one", () => {
    const { fx, steps } = slice({ record: false });
    manifest(fx, "2.0.0");
    input(fx, "2");
    rebase(fx);

    const r = land(fx);

    expect(r.code, r.out).toBe(0);
    expect(steps()).toBe("gate\n");
  });

  it("runs both steps in the session with slice-refresh.sh, and the land does not again", () => {
    const { fx, steps } = slice();
    manifest(fx, "2.0.0");
    input(fx, "2");
    rebase(fx);

    const r = refresh(fx);

    expect(r.code, r.out).toBe(0);
    expect(steps()).toBe("install\nrefresh\n");
    expect(r.out).toContain("the rebase brought a new package.json");
    expect(r.out).toContain("the rebase brought gen/in.txt");
    // The session commits what the refresh changed; nothing here does.
    expect(r.out).toContain("not committed yet: gen/out.txt");
    expect(git(fx.wt(40), "status", "--porcelain")).toBe("M gen/out.txt");
    git(fx.wt(40), "commit", "-qam", "chore: regen");

    // The record moved: a second run has nothing to do, in one line.
    const again = refresh(fx);
    expect(again.code, again.out).toBe(0);
    expect(again.out.trim()).toMatch(
      /^✓ #40: nothing to install or refresh — .*$/,
    );
    expect(steps()).toBe("install\nrefresh\n");

    const l = land(fx);
    expect(l.code, l.out).toBe(0);
    expect(steps()).toBe("install\nrefresh\ngate\n");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe("chore: regen");
  });

  it("is still handled at the land when the base moves again afterwards", () => {
    const { fx, steps } = slice();
    manifest(fx, "2.0.0");
    rebase(fx);
    expect(refresh(fx).code).toBe(0);
    // Only the input this time: the manifest is installed already.
    input(fx, "3");

    const r = land(fx);

    expect(r.code, r.out).toBe(0);
    expect(steps()).toBe("install\nrefresh\ngate\n");
    expect(readFileSync(join(fx.main, "gen/out.txt"), "utf8")).toBe("3\n3\n");
  });

  it("keeps the record where it was when a step fails", () => {
    const { fx } = slice({
      install: "test ! -e fail || { echo NOPE; exit 1; }",
    });
    manifest(fx, "2.0.0");
    commitIn(fx.main, "fail", "x\n", "chore: break the install");
    rebase(fx);

    for (let i = 0; i < 2; i++) {
      const r = refresh(fx);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain("NOPE");
      expect(r.out).toContain("./scripts/slice-refresh.sh again");
      expect(r.out).not.toContain("azelf retry");
    }
    const l = land(fx);
    expect(l.out).toContain("azelf retry 40");
    expect(git(fx.main, "log", "-1", "--format=%s")).toBe(
      "chore: break the install",
    );
  });

  // A prep installs and runs no refresh step, so it must not say one ran.
  it("keeps an older record when the worktree is prepped again", () => {
    const { fx, steps } = slice();
    input(fx, "2");
    rebase(fx);
    expect(azelfCli(fx, "provision", "40").code).toBe(0);

    const r = land(fx);

    expect(r.code, r.out).toBe(0);
    expect(steps()).toBe("install\nrefresh\ngate\n");
  });

  // The rebase slice-done.sh names is onto origin's base when that is newer.
  it("counts a rebase onto origin's base while the local one is behind", () => {
    const { fx, steps } = slice();
    const local = git(fx.main, "rev-parse", "HEAD");
    manifest(fx, "2.0.0");
    git(fx.main, "push", "-q", "origin", "main");
    git(fx.main, "reset", "-q", "--hard", local);
    git(fx.wt(40), "rebase", "-q", "origin/main");

    const r = refresh(fx);

    expect(r.code, r.out).toBe(0);
    expect(steps()).toBe("install\n");
    expect(refresh(fx).out).toContain("nothing to install or refresh");
  });

  it("runs every step without a record, because nothing says what is stale", () => {
    const { fx, steps } = slice({ record: false });

    const r = refresh(fx);

    expect(r.code, r.out).toBe(0);
    expect(steps()).toBe("install\nrefresh\n");
    expect(refresh(fx).out).toContain("nothing to install or refresh");
  });

  it("leaves a rebase in progress alone", () => {
    const { fx, steps } = slice();
    commitIn(fx.main, "a.txt", "theirs\n", "chore: theirs");
    shResult(fx.wt(40), "git rebase main");

    const r = azelfCli(fx, "refresh", "40");

    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("a rebase is in progress");
    expect(steps()).toBe("");
  });
});

/**
 * `refresh`: after a rebase that brought a matching file from the base, a
 * step runs in the worktree and what it changes is committed. On consumer-b a
 * generated file's count was merged wrong by hand, and a shared venv was
 * behind main's pins; both are "run the generator again after the rebase".
 */
describe("refreshing after a rebase", () => {
  const REGEN = `refresh: [{ when: ["gen/*.txt"], run: ["bash", "-c", "cat gen/in.txt gen/in.txt > gen/out.txt"], name: "regen" }],`;
  const withBase = (extra: string) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      configExtra: extra,
    });
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return fx;
  };
  const auto = ["--auto", "--once", "-y", "--no-review", "40"];

  it("runs the step the base's change matched, commits its output, and lands", () => {
    c = withBase(REGEN);
    mkdirSync(join(c.main, "gen"));
    commitIn(c.main, "gen/in.txt", "2\n", "main: in");

    const r = runDispatcher(c, auto);

    expect(r.out).toContain(
      "#40: the rebase brought gen/in.txt — refreshing: regen …",
    );
    expect(r.out).toContain("✓ refreshed: committed gen/out.txt (regen)");
    expect(r.code).toBe(0);
    expect(readFileSync(join(c.main, "gen/out.txt"), "utf8")).toBe("2\n2\n");
    expect(git(c.main, "log", "--format=%s", "-2")).toBe(
      "chore: refresh after the rebase — regen\nfeat: a",
    );
  });

  it("runs nothing when the base's change matches no step, or the base did not move", () => {
    c = withBase(REGEN);
    commitIn(c.main, "other.txt", "x\n", "main: other");

    const r = runDispatcher(c, auto);

    expect(r.out).not.toContain("refreshing:");
    expect(r.code).toBe(0);
  });

  it("parks on a step that fails, and says how to go on", () => {
    c = withBase(
      'refresh: [{ when: ["gen/**"], run: ["false"], name: "broken" }],',
    );
    mkdirSync(join(c.main, "gen"));
    commitIn(c.main, "gen/in.txt", "2\n", "main: in");

    const r = runDispatcher(c, auto);

    expect(r.out).toContain(
      "refresh step `broken` failed after the rebase — run it in the worktree, commit what it changes, and azelf retry 40",
    );
    expect(r.code).toBe(1);
    expect(existsSync(join(c.wt(40), "a.txt"))).toBe(true);
  });

  /**
   * A slice its session rebased itself, over a base that brought gen/in.txt, so
   * the land owes it the step though it rebases nothing.
   */
  const rebasedByItsSession = (extra: string) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      configExtra: extra,
    });
    // The record, as a prep writes it.
    writeFileSync(
      git(
        fx.wt(40),
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "azelf-base",
      ),
      `${git(fx.main, "rev-parse", "main")}\n`,
    );
    commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
    mkdirSync(join(fx.main, "gen"));
    commitIn(fx.main, "gen/in.txt", "2\n", "main: in");
    git(fx.main, "push", "-q", "origin", "main");
    git(fx.wt(40), "rebase", "-q", "main");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    return fx;
  };
  const DIRTY =
    "worktree is dirty (someone kept working after marking it done)";

  it.each([
    ["with a step due", REGEN],
    ["with none", ""],
  ])("refuses a file written after done, %s", (_, extra) => {
    c = rebasedByItsSession(extra);
    writeFileSync(join(c.wt(40), "wip.txt"), "half an idea\n");

    const r = runDispatcher(c, auto);

    expect(r.out).toContain(DIRTY);
    expect(r.out).not.toContain("refreshing:");
    expect(r.code).toBe(1);
    expect(git(c.main, "log", "--format=%s", "-1")).toBe("main: in");
    expect(git(c.wt(40), "log", "--format=%s", "-1")).toBe("feat: a");
    expect(readFileSync(join(c.wt(40), "wip.txt"), "utf8")).toBe(
      "half an idea\n",
    );
  });

  it("lands it without the file, with what the step wrote", () => {
    c = rebasedByItsSession(REGEN);

    const r = runDispatcher(c, auto);

    expect(r.code).toBe(0);
    expect(git(c.main, "log", "--format=%s", "-2")).toBe(
      "chore: refresh after the rebase — regen\nfeat: a",
    );
  });

  it("takes out what a failed step left, keeps it, and lands at the next try", () => {
    c = rebasedByItsSession(
      `refresh: [{ when: ["gen/*.txt"], run: ["bash", "-c", "echo half > gen/out.txt; echo half >> a.txt; [ ! -f ../down ] && git checkout -q a.txt && echo whole > gen/out.txt"], name: "regen" }],`,
    );
    const wt = c.wt(40);
    writeFileSync(join(c.root, "down"), "");

    const first = runDispatcher(c, auto);

    expect(first.code).toBe(1);
    expect(first.out).toContain("refresh step `regen` failed after the rebase");
    expect(git(wt, "status", "--porcelain")).toBe("");
    const kept = first.out.match(/git stash show -p ([0-9a-f]+)/)?.[1] ?? "";
    expect(git(wt, "show", `${kept}:gen/out.txt`)).toBe("half");
    expect(git(wt, "show", `${kept}:a.txt`)).toBe("a\nhalf");
    // Beside the stash that every worktree and session of the repo shares.
    expect(git(wt, "stash", "list")).toBe("");

    rmSync(join(c.root, "down"));
    const second = runDispatcher(c, auto);

    expect(second.out).not.toContain(DIRTY);
    expect(second.code).toBe(0);
    expect(readFileSync(join(c.main, "gen/out.txt"), "utf8")).toBe("whole\n");
    expect(readFileSync(join(c.main, "a.txt"), "utf8")).toBe("a\n");
  });

  it("the config refuses a step without patterns or without a command", async () => {
    for (const value of [
      '[{ when: [], run: ["true"] }]',
      '[{ when: ["a"], run: "true" }]',
      '"true"',
    ]) {
      c = makeConsumer({ configExtra: `refresh: ${value},` });
      const r = runDispatcher(c, ["--plan"]);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        "refresh must be an array of { when: [path patterns], run: [argv], name? }",
      );
      await endConsumer(c);
    }
  });
});

/**
 * Someone fixing a slice by hand while the dispatcher runs. Its land used to
 * start a rebase of its own when the base had moved, fail on theirs, and
 * `git rebase --abort` it, resolution and all.
 */
describe("a hand fix in progress", () => {
  /**
   * ticket/40 marked done, conflicting with main in a.txt, and stopped
   * mid-rebase with the conflict resolved and staged but not continued. Then
   * main moves again, so the branch is behind it and a land would rebase.
   */
  const midRebase = () => {
    const fx = makeConsumer({ worktrees: [40], remote: true });
    commitIn(fx.wt(40), "a.txt", "branch\n", "feat: a");
    sh(fx.wt(40), "./scripts/slice-done.sh");
    commitIn(fx.main, "a.txt", "main\n", "main: a");
    expect(() => git(fx.wt(40), "rebase", "main")).toThrow();
    writeFileSync(join(fx.wt(40), "a.txt"), "resolved\n");
    git(fx.wt(40), "add", "a.txt");
    commitIn(fx.main, "b.txt", "b\n", "main: b");
    return fx;
  };

  const SEEN =
    "#40: a rebase is in progress in its worktree, with no session running there — someone is fixing it by hand, most likely. Not landing or relaunching it until the rebase is finished or aborted.";

  it("leaves a hand rebase alone when main has moved", () => {
    c = midRebase();

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(SEEN);
    expect(r.out).not.toContain("marked done");
    expect(r.out).not.toContain("rebasing before the gates");
    expect(rebaseInProgress(c.wt(40))).toBe(true);
    expect(readFileSync(join(c.wt(40), "a.txt"), "utf8")).toBe("resolved\n");
    expect(git(c.main, "log", "-1", "--format=%s")).toBe("main: b");
  });

  it("does not call it a hand fix while a session that said done is still open", () => {
    c = midRebase();
    asleepSession(c, 40, c.main);

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain("--once: stopping here.");
    expect(r.out).not.toContain("with no session running there");
    expect(r.out).not.toContain("marked done");
    expect(rebaseInProgress(c.wt(40))).toBe(true);
  });

  it("says so once, and lands it once the rebase is finished", async () => {
    c = midRebase();
    d = startDispatcher(c, [
      "--auto",
      "-y",
      "--no-review",
      "--interval",
      "1",
      "40",
    ]);
    await d.until(SEEN);
    await d.until(/\[round 3\]/);

    git(c.wt(40), "-c", "core.editor=true", "rebase", "--continue");
    await d.until("plan complete");

    const out = d.output();
    expect(out.split(SEEN).length - 1).toBe(1);
    expect(out).toContain(
      "#40: nothing is in progress in its worktree any more — back in the run.",
    );
    expect(await d.exited).toBe(0);
    expect(readFileSync(join(c.main, "a.txt"), "utf8")).toBe("resolved\n");
    expect(git(c.main, "log", "--format=%s", "-3")).toBe(
      "feat: a\nmain: b\nmain: a",
    );
  });

  it("names the dead dispatcher whose resolver left the rebase", () => {
    c = midRebase();
    const dead = spawnSync("true").pid;
    writeFileSync(
      join(
        git(
          c.wt(40),
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "rebase-merge",
        ),
        "azelf-resolver",
      ),
      `pid=${dead}\nstarted=\nlabel=#40\nsince=2026-10-09T12:00:00.000Z\n`,
    );

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(
      `#40: a rebase is in progress in its worktree, left by the conflict resolver of a dispatcher that is no longer running (pid ${dead}). Nothing will finish it: finish it by hand, or git -C ${c.wt(
        40,
      )} rebase --abort — either way it is back in the run once the rebase is over.`,
    );
    expect(r.out).not.toContain(SEEN);
    expect(rebaseInProgress(c.wt(40))).toBe(true);
  });

  it("names a merge in progress, and leaves it alone too", () => {
    c = makeConsumer({ worktrees: [40], remote: true });
    commitIn(c.wt(40), "a.txt", "branch\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    commitIn(c.main, "a.txt", "main\n", "main: a");
    expect(() => git(c?.wt(40) as string, "merge", "main")).toThrow();

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain("#40: a merge is in progress in its worktree");
    expect(r.out).not.toContain("marked done");
    expect(
      existsSync(
        git(
          c.wt(40),
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          "MERGE_HEAD",
        ),
      ),
    ).toBe(true);
  });
});

/**
 * A slice is cut from what will land: local main when it is ahead of origin,
 * because a land rebases onto local main and pushes it. The plan says so
 * before anything is cut, and a main that has diverged stops the dispatch.
 */
describe("the base branch ahead of origin", () => {
  it("is where a new slice is cut from, and the plan names the commits", () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    c.setTicket("40", {});
    commitIn(c.main, "local.txt", "x\n", "feat: only on local main");
    const sha = git(c.main, "rev-parse", "--short", "HEAD");
    const r = runDispatcher(c, ["--once", "-y", "40"]);

    expect(r.out).toContain(
      `ℹ main is 1 commit ahead of origin/main. Slices are cut from it, and the first land pushes it:\n      ${sha} feat: only on local main\n`,
    );
    expect(r.out).toContain(
      "on new branch ticket/40, from local main (1 commit(s) ahead of origin — the first land pushes them)",
    );
    expect(git(c.wt(40), "log", "--format=%s")).toContain(
      "feat: only on local main",
    );
  });

  it("stops a dispatch when main and origin have diverged, and the prep refuses too", () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    c.setTicket("40", {});
    const other = join(c.root, "other");
    git(c.root, "clone", "-q", join(c.root, "remote"), other);
    commitIn(other, "theirs.txt", "x\n", "feat: theirs");
    git(other, "push", "-q", "origin", "main");
    commitIn(c.main, "ours.txt", "x\n", "feat: ours");

    const LINE =
      "✗ main and origin/main have diverged (1 and 1 commits), so no land could push. Pull or rebase main first.";
    const plan = runDispatcher(c, ["--plan", "40"]);
    expect(plan.code).toBe(0);
    expect(plan.out).toContain(LINE);

    const r = runDispatcher(c, ["-y", "40"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(LINE);
    expect(r.out).toContain(
      "not dispatching: main and origin/main have diverged.",
    );
    expect(r.out).not.toContain("prepping #40");
    expect(existsSync(c.wt(40))).toBe(false);

    const prep = shResult(c.main, "./scripts/slice-session.sh 40 --prep-only");
    expect(prep.ok).toBe(false);
    expect(prep.out).toContain(
      "error: main and origin/main have diverged (1 and 1 commits), so no land could push.",
    );
    expect(existsSync(c.wt(40))).toBe(false);
  });

  it("says nothing when main is level with origin", () => {
    c = makeConsumer({ remote: true, agent: ["true"] });
    c.setTicket("40", {});
    const r = runDispatcher(c, ["--once", "-y", "40"]);

    expect(r.out).toContain("prepping #40");
    expect(r.out).not.toContain("ahead of origin");
    expect(r.out).not.toContain("diverged");
    expect(r.out).toContain("on new branch ticket/40\n");
  });
});

/**
 * The local base is origin's at the start of every round. Before this the
 * dispatcher fetched once, at the start, and said nothing when the base was
 * merely behind; every rebase, diff and overlap check then used a base origin
 * had left behind. On consumer-b that was a dispatcher clone nobody pulled by
 * hand, stale for a day of hand merges from another checkout.
 */
describe("the base branch behind origin", () => {
  /** A commit pushed to origin from another checkout. */
  const theirs = (fx: Consumer) => {
    const other = join(fx.root, "other");
    git(fx.root, "clone", "-q", join(fx.root, "remote"), other);
    commitIn(other, "theirs.txt", "x\n", "feat: theirs");
    git(other, "push", "-q", "origin", "main");
  };

  it("is fast-forwarded at the start, before the rebase, and the slice's files are only its own", () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      gate: ["true"],
    });
    theirs(c);
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toMatch(
      /main was 1 commit behind origin\/main — fast-forwarded onto it \(now [0-9a-f]{7}\)/,
    );
    expect(r.out.indexOf("fast-forwarded onto it")).toBeLessThan(
      r.out.indexOf("#40 is behind main — rebasing before the gates"),
    );
    expect(r.out).toContain("running 1 gate(s) for #40 (1 files)");
    expect(r.code).toBe(0);
    expect(git(c.main, "log", "--format=%s")).toBe(
      "feat: a\nfeat: theirs\ninit",
    );
    expect(git(c.main, "rev-parse", "main")).toBe(
      git(c.main, "rev-parse", "origin/main"),
    );
  });

  it("is fast-forwarded at the start of a later round, before that round's land", async () => {
    c = makeConsumer({ worktrees: [40], remote: true, agent: ["true"] });
    sessions.push(fakeSession(c, 40));

    d = startDispatcher(c, ["-y", "--no-review", "--interval", "1", "40"]);
    await d.until("[round 1] 1 running");
    theirs(c);
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    await d.until("plan complete");

    expect(await d.exited).toBe(0);
    const out = d.output();
    expect(out).toMatch(
      /main was 1 commit behind origin\/main — fast-forwarded onto it/,
    );
    expect(out.indexOf("fast-forwarded onto it")).toBeLessThan(
      out.indexOf("#40 is behind main — rebasing before the gates"),
    );
    expect(git(c.main, "log", "--format=%s")).toBe(
      "feat: a\nfeat: theirs\ninit",
    );
  });

  it("parks a branch the base already contains as a land, not as red gates, and runs no gate", () => {
    c = makeConsumer({
      worktrees: [40],
      remote: true,
      agent: ["true"],
      gate: ["bash", "-c", "touch ../gate-ran"],
    });
    commitIn(c.wt(40), "a.txt", "a\n", "feat: a");
    sh(c.wt(40), "./scripts/slice-done.sh");
    // Moved past it by hand, and pushed.
    git(c.main, "merge", "-q", "--ff-only", "ticket/40");
    git(c.main, "push", "-q", "origin", "main");

    const r = runDispatcher(c, ["--auto", "--once", "-y", "--no-review", "40"]);

    expect(r.out).toContain(
      "ticket/40 adds nothing to main — every commit on it is already there. Did it land already, or was main moved past it by hand? If its work is on main, ./scripts/slice-land.sh 40 from the main checkout closes the ticket and removes the worktree",
    );
    expect(r.out).not.toContain("the gates are red");
    expect(r.out).not.toContain("nothing to land");
    expect(r.out).not.toContain("running 1 gate(s)");
    expect(existsSync(join(c.root, "gate-ran"))).toBe(false);
    expect(r.code).toBe(1);
  });
});
