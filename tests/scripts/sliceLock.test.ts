import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Owner,
  acquire,
  processStart,
  readOwner,
  release,
  tryTakeGateSlot,
} from "@/scripts/slice-lock";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AZELF, deadPid, startScript } from "./fixture";

/**
 * The land lock and the gate lock share this. The contention tests use real
 * processes through the command line slice-land.sh calls, because what is
 * under test is exactly what happens between two of them.
 */

const LOCK_CLI = join(AZELF, "scripts", "slice-lock.ts");

let root: string;
let dir: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "azelf-lock-")));
  dir = join(root, "azelf-test.lock");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const plant = (o: Partial<Owner> & { pid: number }) => {
  mkdirSync(dir);
  writeFileSync(
    join(dir, "owner"),
    `pid=${o.pid}\nstarted=${o.started ?? ""}\nlabel=${
      o.label ?? "ticket/99"
    }\nsince=${o.since ?? "2026-09-23T10:00:00.000Z"}\n`,
  );
};

/**
 * A process that takes the lock through the command line, prints `taken`,
 * holds it until `go` exists, and releases it.
 */
const holder = (label: string, go: string) =>
  startScript(
    root,
    `bun ${LOCK_CLI} acquire ${dir} --pid $$ --label ${label} --what land
echo taken
while [ ! -f ${go} ]; do sleep 0.1; done
bun ${LOCK_CLI} release ${dir} --pid $$`,
  );

describe("slice-lock", () => {
  it("makes a second process wait, naming the first, then lets it through", async () => {
    const go = join(root, "go");
    const a = holder("ticket/40", go);
    try {
      await a.until("taken");
      const b = holder("ticket/41", join(root, "go-b"));
      try {
        await b.until(
          new RegExp(`waiting for ticket/40's land \\(pid ${a.pid}, since `),
        );
        expect(b.output()).not.toContain("taken");
        expect(readOwner(dir)?.label).toBe("ticket/40");

        writeFileSync(go, "");
        await b.until("taken");
        expect(await a.exited).toBe(0);
        expect(readOwner(dir)).toMatchObject({
          label: "ticket/41",
          pid: b.pid,
        });
        // Printed once, not once per poll.
        expect(b.output().match(/waiting for/g)).toHaveLength(1);

        writeFileSync(join(root, "go-b"), "");
        expect(await b.exited).toBe(0);
      } finally {
        await b.stop();
      }
    } finally {
      writeFileSync(go, "");
      await a.stop();
    }
    expect(existsSync(dir)).toBe(false);
    // Nothing left beside it: no private dirs, nothing moved aside.
    expect(readdirSync(root).filter((f) => f.startsWith("azelf-"))).toEqual([]);
  });

  it("takes over from a holder that is no longer running, and says so", () => {
    const pid = deadPid();
    plant({ pid });
    const gone: (Owner | null)[] = [];
    const r = acquire(dir, {
      pid: process.pid,
      label: "#40",
      onTakeover: (h) => gone.push(h),
    });
    expect(r).toEqual({ ok: true });
    expect(gone).toHaveLength(1);
    expect(gone[0]).toMatchObject({ pid, label: "ticket/99" });
    expect(readOwner(dir)).toMatchObject({ pid: process.pid, label: "#40" });
  });

  it("takes over from a pid that is running but was started after the lock was taken — a reused pid", () => {
    plant({ pid: process.pid, started: "Mon Jan  1 00:00:00 2001" });
    const gone: (Owner | null)[] = [];
    const r = acquire(dir, {
      pid: process.pid,
      label: "#40",
      onTakeover: (h) => gone.push(h),
    });
    expect(r.ok).toBe(true);
    expect(gone).toHaveLength(1);
  });

  /**
   * `ps` prints a date in its caller's locale, so two processes with different
   * ones read two texts for one start.
   */
  describe("between two locales", () => {
    const DE = "de_DE.UTF-8";
    const psStart = (env: NodeJS.ProcessEnv) =>
      spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], {
        encoding: "utf8",
        env,
      }).stdout.trim();

    /**
     * This environment under `locale`. Where the machine has no German, a `ps`
     * first on PATH stands in for one that does.
     */
    const under = (locale: string): NodeJS.ProcessEnv => {
      const env = { ...process.env, LC_ALL: locale };
      if (
        psStart({ ...env, LC_ALL: DE }) !== psStart({ ...env, LC_ALL: "C" })
      ) {
        return env;
      }
      const bin = join(root, "bin");
      if (!existsSync(bin)) {
        const real = spawnSync("which", ["ps"], { encoding: "utf8" });
        mkdirSync(bin);
        writeFileSync(
          join(bin, "ps"),
          `#!/bin/sh
[ "$LC_ALL" = "${DE}" ] && printf 'de: '
exec ${real.stdout.trim()} "$@"
`,
          { mode: 0o755 },
        );
      }
      return { ...env, PATH: `${bin}:${process.env.PATH}` };
    };

    /** Takes the lock for this process, from one that runs under `locale`. */
    const takeUnder = (locale: string) => {
      const r = spawnSync(
        "bun",
        [
          ...[LOCK_CLI, "acquire", dir, "--pid", String(process.pid)],
          ...["--label", "#31", "--what", "land"],
        ],
        { encoding: "utf8", env: under(locale) },
      );
      expect(r.status, r.stderr).toBe(0);
    };

    /** What `isRunning` says of the lock's holder, asked under `locale`. */
    const runningUnder = (locale: string) => {
      const r = spawnSync(
        "bun",
        [
          "-e",
          `import { isRunning, readOwner } from ${JSON.stringify(LOCK_CLI)};
console.log(isRunning(readOwner(${JSON.stringify(dir)})));`,
        ],
        { encoding: "utf8", env: under(locale) },
      );
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };

    it.each([
      [DE, "C"],
      ["C", DE],
    ])("a lock taken under %s is alive when asked under %s", (taken, asked) => {
      takeUnder(taken);
      expect(runningUnder(asked)).toBe("true");
    });

    it("a lock from before the locale was fixed stays alive for its own", () => {
      const env = under(DE);
      const started = psStart(env);
      expect(started).not.toBe(psStart({ ...env, LC_ALL: "C" }));
      plant({ pid: process.pid, started });
      expect(runningUnder(DE)).toBe("true");
    });

    it("a reused pid is still seen as dead", () => {
      plant({ pid: process.pid, started: "Mon Jan  1 00:00:00 2001" });
      expect(runningUnder(DE)).toBe("false");
      expect(runningUnder("C")).toBe("false");
    });
  });

  it("takes over a lock with no owner file", () => {
    mkdirSync(dir);
    const r = acquire(dir, { pid: process.pid, label: "#40" });
    expect(r.ok).toBe(true);
    expect(readOwner(dir)?.label).toBe("#40");
  });

  it("does not take over from a live holder, and gives up at the deadline", () => {
    plant({
      pid: process.pid,
      started: processStart(process.pid) ?? "",
      label: "#31",
    });
    const waited: (Owner | null)[] = [];
    const t0 = Date.now();
    const r = acquire(dir, {
      pid: process.pid,
      label: "#40",
      waitMs: 300,
      pollMs: 50,
      onWait: (h) => waited.push(h),
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.holder?.label).toBe("#31");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(waited).toHaveLength(1);
    expect(readOwner(dir)?.label).toBe("#31");
  });

  it("says who it gave up on, from the command line, and exits 1", () => {
    // The first holder is the bash itself, alive while the second waits.
    const r = spawnSync(
      "bash",
      [
        "-c",
        `bun ${LOCK_CLI} acquire ${dir} --pid $$ --label ticket/40 --what land
         bun ${LOCK_CLI} acquire ${dir} --pid $PPID --label ticket/41 --what land --wait 1`,
      ],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/waiting for ticket\/40's land \(pid \d+/);
    expect(r.stderr).toMatch(
      /error: gave up after 1s waiting for ticket\/40's land/,
    );
  });

  it("is released only by its holder", () => {
    expect(acquire(dir, { pid: process.pid, label: "#40" }).ok).toBe(true);
    expect(release(dir, process.pid + 1)).toBe(false);
    expect(existsSync(dir)).toBe(true);
    expect(release(dir, process.pid)).toBe(true);
    expect(existsSync(dir)).toBe(false);
    // Releasing a lock nobody holds is not an error.
    expect(release(dir, process.pid)).toBe(false);
  });

  it("reads no lock as undefined and a broken one as null", () => {
    expect(readOwner(dir)).toBeUndefined();
    mkdirSync(dir);
    expect(readOwner(dir)).toBeNull();
    writeFileSync(join(dir, "owner"), "pid=nope\n");
    expect(readOwner(dir)).toBeNull();
  });
});

/** `landGatesAtOnce`: so many lands run their gates at once on this machine. */
describe("the gate slots", () => {
  beforeEach(() => {
    process.env.AZELF_LOCKS_DIR = root;
  });
  const slot = (n: number) => join(root, "gate-slots", String(n));
  const me = (label: string): Owner => ({
    pid: process.pid,
    started: processStart(process.pid) ?? "",
    label,
    since: "2026-12-30T10:00:00.000Z",
  });
  const take = (label: string, limit: number) =>
    tryTakeGateSlot(me(label), limit);

  it("gives out as many as the limit, then names who has them, and has one again after a release", () => {
    expect(take("#1 in a", 2)).toEqual({ taken: true, dir: slot(1) });
    expect(take("#2 in b", 2)).toEqual({ taken: true, dir: slot(2) });
    expect(take("#3 in c", 2)).toMatchObject({
      taken: false,
      holders: [{ label: "#1 in a" }, { label: "#2 in b" }],
    });

    expect(release(slot(1), process.pid)).toBe(true);
    expect(take("#3 in c", 2)).toEqual({ taken: true, dir: slot(1) });
  });

  it("counts the ones that a run with a higher limit took", () => {
    for (const label of ["#1 in a", "#2 in a", "#3 in a"]) take(label, 3);
    release(slot(1), process.pid);

    expect(take("#4 in b", 2).taken).toBe(false);
    expect(take("#4 in b", 3)).toEqual({ taken: true, dir: slot(1) });
    expect(take("#5 in c", Number.POSITIVE_INFINITY)).toEqual({
      taken: true,
      dir: slot(4),
    });
  });

  it("takes over the one of a process that is gone", () => {
    tryTakeGateSlot({ ...me("#1 in a"), pid: deadPid(), started: "" }, 1);
    expect(take("#2 in b", 1)).toMatchObject({
      taken: true,
      dir: slot(1),
      tookOver: { label: "#1 in a" },
    });
    expect(readOwner(slot(1))?.label).toBe("#2 in b");
  });
});
