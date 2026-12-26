import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WAIT_LIMIT_MS, WAIT_POLLS } from "../limits";
import { AZELF } from "./fixture";

type Result = {
  ok: boolean;
  out: string;
  status: number | null;
  stoppedMs?: number;
};

const SCRIPT = join(AZELF, "scripts", "slice-par.ts");

function par(
  commands: string[][],
  timeoutMs = WAIT_LIMIT_MS,
  cwd = process.cwd(),
) {
  const r = spawnSync("bun", [SCRIPT], {
    input: JSON.stringify({ cwd, timeoutMs, commands }),
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Result[];
}

describe("slice-par.ts", () => {
  it("answers in the order of the commands, with stdout then stderr", () => {
    expect(
      par([
        ["bash", "-c", "sleep 0.3; echo first"],
        ["bash", "-c", "echo second; echo err >&2; exit 3"],
      ]),
    ).toEqual([
      { ok: true, out: "first", status: 0 },
      { ok: false, out: "second\nerr", status: 3 },
    ]);
  });

  it("runs them at once: each sees the other start", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "azelf-par-")));
    const waitFor = (me: string, other: string) => [
      "bash",
      "-c",
      `touch ${me}; for _ in $(seq ${WAIT_POLLS}); do [ -f ${other} ] && exit 0; sleep 0.1; done; exit 1`,
    ];
    const [a, b] = par(
      [waitFor("a", "b"), waitFor("b", "a")],
      WAIT_LIMIT_MS,
      dir,
    );
    expect(a?.ok).toBe(true);
    expect(b?.ok).toBe(true);
  });

  it("a command that cannot start is a failed answer, and leaves the others alone", () => {
    const [missing, fine] = par([["azelf-no-such-binary"], ["echo", "fine"]]);
    expect(missing?.ok).toBe(false);
    expect(missing?.status).toBeNull();
    expect(missing?.out).toMatch(/ENOENT|not found|azelf-no-such-binary/i);
    expect(fine).toEqual({ ok: true, out: "fine", status: 0 });
  });

  it("a timeout ends that command, keeps what it printed, and says so", () => {
    const [slow, fine] = par(
      [
        ["bash", "-c", "echo partial; exec sleep 30"],
        ["echo", "fine"],
      ],
      500,
    );
    expect(slow?.ok).toBe(false);
    expect(slow?.out).toBe("partial\ntimed out after 1 s");
    expect(fine?.ok).toBe(true);
  });

  it("keeps a long answer whole, characters split across chunks included", () => {
    const [long] = par([
      ["bash", "-c", 'for _ in $(seq 60000); do printf "ä—"; done'],
    ]);
    expect(long?.ok).toBe(true);
    expect(long?.out).toBe("ä—".repeat(60000));
  });

  it("answers after a timeout though a process left behind holds the pipe", () => {
    const started = Date.now();
    const [held] = par([["bash", "-c", "echo hi; sleep 60 & wait"]], 500);
    expect(held?.ok).toBe(false);
    expect(held?.out).toBe("hi\ntimed out after 1 s");
    // Not when the sleep ends and lets go of it.
    expect(Date.now() - started).toBeLessThan(50_000);
  });

  it("an argument spawn cannot pass at all is a failed answer too", () => {
    const [bad] = par([["echo", "a\u0000b"]]);
    expect(bad?.ok).toBe(false);
    expect(bad?.status).toBeNull();
  });
});

/**
 * SIGSTOP and SIGCONT stand in for the Mac's sleep: to the whole process group,
 * since a sleep stops the commands too.
 */
describe("slice-par.ts while the Mac sleeps", () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /**
   * Run `script`, stop everything for `stopMs` once it has made the file
   * `started`, and make the file `go` in the meantime.
   */
  async function parAsleep(script: string, timeoutMs: number, stopMs: number) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "azelf-par-")));
    const child = spawn("bun", [SCRIPT], {
      stdio: ["pipe", "pipe", "inherit"],
      detached: true,
    });
    const group = -(child.pid as number);
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    const closed = new Promise((r) => child.on("close", r));
    try {
      child.stdin.end(
        JSON.stringify({
          cwd: dir,
          timeoutMs,
          gapMs: 1000,
          commands: [["bash", "-c", script]],
        }),
      );
      const end = Date.now() + WAIT_LIMIT_MS;
      while (!existsSync(join(dir, "started"))) {
        if (Date.now() > end) throw new Error("the command never started");
        await pause(20);
      }
      process.kill(group, "SIGSTOP");
      await pause(stopMs);
      writeFileSync(join(dir, "go"), "");
      process.kill(group, "SIGCONT");
      await closed;
      return (JSON.parse(out) as Result[])[0];
    } finally {
      try {
        process.kill(group, "SIGKILL");
      } catch {
        // It has ended, as it should have.
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const UNTIL_GO = "touch started; until [ -f go ]; do sleep 0.1; done";

  it("a gap longer than the limit does not use it up, and is reported", async () => {
    const r = await parAsleep(`${UNTIL_GO}; sleep 1; echo done`, 5000, 6000);
    expect(r).toMatchObject({ ok: true, out: "done", status: 0 });
    expect(r?.stoppedMs).toBeGreaterThan(5000);
  });

  it("a command that ended in the gap reports it too", async () => {
    const r = await parAsleep(
      `${UNTIL_GO}; echo cut >&2; exit 1`,
      WAIT_LIMIT_MS,
      2000,
    );
    expect(r).toMatchObject({ ok: false, out: "cut", status: 1 });
    expect(r?.stoppedMs).toBeGreaterThan(1000);
  });

  it("the limit still holds after a gap", async () => {
    const r = await parAsleep("touch started; exec sleep 60", 1500, 2000);
    expect(r?.ok).toBe(false);
    expect(r?.out).toBe("timed out after 2 s");
    expect(r?.stoppedMs).toBeGreaterThan(1000);
  });

  it("a timeout without a gap reports none", () => {
    const r = spawnSync("bun", [SCRIPT], {
      input: JSON.stringify({
        cwd: process.cwd(),
        timeoutMs: 500,
        gapMs: WAIT_LIMIT_MS,
        commands: [["sleep", "60"]],
      }),
      encoding: "utf8",
    });
    const [slow] = JSON.parse(r.stdout) as Result[];
    expect(slow?.out).toBe("timed out after 1 s");
    expect(slow).not.toHaveProperty("stoppedMs");
  });
});
