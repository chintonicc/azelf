import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type Consumer,
  type Dispatcher,
  makeConsumer,
  runDispatcher,
  startDispatcher,
} from "./fixture";
import { endAfterEach } from "./runFixture";
import { cutOff } from "./transcripts";

/** The effort level of a session that replaces one an API error cut off. */

const MIN = 60_000;
let d: Dispatcher | undefined;
let stop: (() => void) | undefined;
endAfterEach(() => {
  stop?.();
  stop = undefined;
  d = undefined;
});

/**
 * Real sessions, as in sliceApiError.test.ts: the first `cuts` of them leave the
 * transcript of a cut session and idle, the next one commits and exits.
 */
const cutSessions = (cuts: number, effort?: string) => {
  const tag = `azelf-effort-idle-${process.pid}-${Date.now()}`;
  stop = () => spawnSync("pkill", ["-f", tag]);
  const old = (min: number) =>
    `perl -e 'utime(time-${min * 60}, time-${min * 60}, @ARGV)'`;
  const agent = `
echo "$*" | sed 's/ *x .*//' >> ../sessions
n=$(wc -l < ../sessions | tr -d ' ')
if [ $n -gt ${cuts} ]; then
  echo a > a.txt; git add a.txt; git commit -qm 'feat: a'; exit 0
fi
dir="$CLAUDE_CONFIG_DIR/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"
mkdir -p "$dir"; cp ../cut.jsonl "$dir/$n.jsonl"; ${old(10)} "$dir/$n.jsonl"
${old(20)} .slice-live
exec bash -c 'while :; do sleep 1; done' ${tag}`;
  const fx = makeConsumer({
    remote: true,
    effort,
    agent: ["bash", "-c", agent, "agent"],
    launch: true,
    startingGraceMs: 1_000,
  });
  // The first commit is the base's own, and as old as the test: the slice has
  // to look idle for longer than the five minutes a cut session is given.
  spawnSync(
    "git",
    ["-C", fx.main, "commit", "-q", "--amend", "--no-edit", "--allow-empty"],
    {
      env: {
        ...process.env,
        GIT_COMMITTER_DATE: `@${Math.floor(Date.now() / 1000) - 1200} +0000`,
      },
    },
  );
  spawnSync("git", ["-C", fx.main, "push", "-qf", "origin", "main"]);
  writeFileSync(join(fx.root, "cut.jsonl"), cutOff(Date.now() - 10 * MIN));
  return { fx, env: { CLAUDE_CONFIG_DIR: join(fx.root, "claude") } };
};
const flags = (fx: Consumer) =>
  readFileSync(join(fx.root, "sessions"), "utf8")
    .replace(/\n$/, "")
    .split("\n");
const ARGS = ["--auto", "--no-review", "-y"];

describe("a session started again after an API error", () => {
  it("gets the level it had, from the same dispatcher and from a new one", async () => {
    const { fx, env } = cutSessions(2, "high");
    fx.setTicket("40", { labels: ["effort:low"] });
    const first = runDispatcher(fx, [...ARGS, "--once", "40"], { env });
    expect(first.out).toContain("#40 runs at effort low (label)");
    // The slice has its level by now: a label does not change it any more.
    fx.setTicket("40", { labels: ["effort:max"] });

    d = startDispatcher(fx, [...ARGS, "--interval", "0.2", "40"], { env });
    await d.until("plan complete");

    expect(d.output().match(/an API error cut its session off/g)).toHaveLength(
      2,
    );
    expect(flags(fx)).toEqual(Array(3).fill("--effort low"));
  });

  it("gets no flag without effort in the config", async () => {
    const { fx, env } = cutSessions(1);
    fx.setTicket("40", { labels: ["effort:low"] });

    d = startDispatcher(fx, [...ARGS, "--interval", "0.2", "40"], { env });
    await d.until("plan complete");

    expect(flags(fx)).toEqual(["", ""]);
    expect(d.output()).not.toMatch(/effort/);
  });
});
