import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REVIEW_OPENING } from "../../scripts/slice-transcript";
import {
  type Consumer,
  type Dispatcher,
  commitIn,
  fakeSession,
  makeConsumer,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";
import { azelfRelaunch, endAfterEach, sessions } from "./runFixture";
import { usedTranscript } from "./transcripts";

/**
 * The effort level through a run: what a session, a review and the resolver
 * start with, one level up after a BLOCK, and the record. A level kept over an
 * API error is in sliceRunEffortKept.test.ts.
 */

let c: Consumer | undefined;
let d: Dispatcher | undefined;
endAfterEach(() => {
  c = undefined;
  d = undefined;
});

/** Logs its flags, commits, and says done. */
const AGENT = `echo "$*" | sed 's/ x .*//' >> ../sessions
echo x >> a.txt; git add a.txt; git commit -qm "feat: a"; ./scripts/slice-done.sh`;
/** Logs what follows the prompt. Blocks until ../pass is there. */
const REVIEWER = `shift; echo "[$*]" >> ../reviews
if [ -e ../pass ]; then echo "VERDICT: PASS"; else echo "VERDICT: BLOCK"; fi`;

const lines = (fx: Consumer, name: string) =>
  readFileSync(join(fx.root, name), "utf8").trim().split("\n");
const RECORD = join(".slice-reviews", "effort.tsv");
/** The record without its header, each line by its column. */
const record = (fx: Consumer) => {
  const [header = [], ...rows] = readFileSync(join(fx.main, RECORD), "utf8")
    .replace(/\n$/, "")
    .split("\n")
    .map((l) => l.split("\t"));
  return rows.map((r) =>
    Object.fromEntries(header.map((name, i) => [name, r[i]])),
  );
};
const env = (fx: Consumer) => ({ CLAUDE_CONFIG_DIR: join(fx.root, "claude") });

describe("effort in a run", () => {
  it("--plan shows the level of a ticket with a label", () => {
    c = makeConsumer({ effort: "high" });
    c.setTicket("40", { title: "plain" });
    c.setTicket("41", { title: "one", labels: ["effort:low"] });
    c.setTicket("42", { title: "two", labels: ["effort:max", "effort:low"] });
    c.setTicket("43", { title: "odd", labels: ["effort:hihg"] });

    const { out } = runDispatcher(c, ["--plan"]);

    expect(out).toContain("#40  plain\n");
    expect(out).toContain("#41  one  [effort low]\n");
    expect(out).toContain(
      "#42  two  [effort max: it carries effort:low, effort:max, and the highest one counts]\n",
    );
    expect(out).toContain("#43  odd  [effort high: effort:hihg names no level");
  });

  it("raises it after a BLOCK, also in a run started since, reviews at the default, and keeps one line", () => {
    c = makeConsumer({
      remote: true,
      effort: "high",
      agent: ["bash", "-c", AGENT, "agent"],
      review: ["bash", "-c", REVIEWER, "reviewer"],
      launch: true,
    });
    const fx = c;
    fx.setTicket("40", { labels: ["effort:low"] });
    const go = () =>
      runDispatcher(fx, ["--auto", "-y", "--interval", "0.2", "40"], {
        env: env(fx),
      });

    const first = go();
    expect(first.out).toContain("#40 runs at effort low (label)\n");
    // Nothing wrote a transcript, and the slice is parked all the same.
    expect(record(fx)).toEqual([
      {
        date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
        ticket: "40",
        outcome: "parked",
        first_level: "low",
        last_level: "low",
        from: "label",
        sent_back: "0",
        minutes: "0",
        session_output_tokens: "",
        session_input_tokens: "",
        review_output_tokens: "",
        review_input_tokens: "",
      },
    ]);

    expect(azelfRelaunch(fx, "40").out).toContain(
      "Its next session runs at effort medium (raised after a BLOCK, from low, the label).",
    );
    // For the same BLOCK, before any session: no second level.
    expect(azelfRelaunch(fx, "40").out).toContain("runs at effort medium");

    const dir = join(
      fx.root,
      "claude",
      "projects",
      realpathSync(fx.wt(40)).replace(/[^a-zA-Z0-9]/g, "-"),
    );
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "s.jsonl"),
      usedTranscript("cli", "x", [["a", 500, 40, 9000]]),
    );
    writeFileSync(
      join(dir, "r.jsonl"),
      usedTranscript("sdk-cli", `${REVIEW_OPENING}: …`, [["r", 60, 3000, 1]]),
    );
    writeFileSync(join(fx.root, "pass"), "");

    const second = go();
    expect(second.code, second.ending).toBe(0);
    expect(second.out).toContain(
      "#40 runs at effort medium (raised after a BLOCK, from low, the label)\n",
    );
    expect(lines(fx, "sessions")).toEqual(["--effort low", "--effort medium"]);
    expect(lines(fx, "reviews")).toEqual(Array(4).fill("[--effort high]"));
    expect(record(fx)).toMatchObject([
      {
        ticket: "40",
        outcome: "landed",
        first_level: "low",
        last_level: "medium",
        from: "label",
        sent_back: "1",
        session_output_tokens: "500",
        session_input_tokens: "40",
        review_output_tokens: "60",
        review_input_tokens: "3000",
      },
    ]);
  });

  it("raises it in the run that got the BLOCK, when the ticket is edited", async () => {
    c = makeConsumer({
      worktrees: [41],
      remote: true,
      effort: "medium",
      agent: ["bash", "-c", AGENT, "agent"],
      review: ["bash", "-c", REVIEWER, "reviewer"],
      launch: true,
    });
    // Keeps the run going while #40 is parked.
    sessions.push(fakeSession(c, 41));
    d = startDispatcher(c, ["--auto", "-y", "--interval", "0.2", "40", "41"], {
      env: env(c),
    });
    await d.until("parked (non-interactive)");
    writeFileSync(join(c.root, "pass"), "");
    c.setTicket("40", { body: "corrected" });

    await d.until(
      "sending it back to a session with the finding. Its next session runs at effort high (raised after a BLOCK, from medium, the default).",
    );
    await d.until("1 running · 0 blocked · 1 open —");

    expect(lines(c, "sessions")).toEqual(["--effort medium", "--effort high"]);
  });
});

describe("the resolver, on a ticket with effort:low", () => {
  const resolved = (opts: Parameters<typeof makeConsumer>[0]) => {
    const fx = makeConsumer({
      worktrees: [40],
      remote: true,
      resolve: [
        "bash",
        "-c",
        'shift; echo "[$*]" >> ../resolver; printf "both\\n" > a.txt',
        "resolver",
      ],
      review: ["bash", "-c", REVIEWER, "reviewer"],
      configExtra: 'resolverCommands: ["npm test"],',
      ...opts,
    });
    writeFileSync(join(fx.root, "pass"), "");
    fx.setTicket("40", { labels: ["effort:low"] });
    commitIn(fx.wt(40), "a.txt", "branch\n", "feat: a");
    commitIn(fx.main, "a.txt", "main\n", "main: a");
    sh(fx.wt(40), "./scripts/slice-done.sh --leave-conflict");
    const r = runDispatcher(fx, ["--auto", "--once", "-y", "40"], {
      env: env(fx),
    });
    expect(r.code, r.ending).toBe(0);
    c = fx;
    return { fx, ...r };
  };

  it("runs at the default, as the reviews do", () => {
    const { fx, out } = resolved({ effort: "high" });
    expect(out).toContain("  effort: high, also for reviews and the resolver;");
    expect(lines(fx, "resolver")).toEqual(["[npm test --effort high]"]);
    expect(lines(fx, "reviews")).toEqual(Array(2).fill("[--effort high]"));
    // No session of this slice ran under `effort`: what is not known is empty.
    expect(record(fx)).toMatchObject([
      { outcome: "landed", first_level: "", sent_back: "", minutes: "" },
    ]);
  });

  it("runs at effort.review when there is one, as the reviews do", () => {
    const { fx, out } = resolved({ effort: "medium", effortReview: "xhigh" });
    expect(out).toContain(
      "  effort: medium, xhigh for reviews and the resolver; a label",
    );
    expect(lines(fx, "resolver")).toEqual(["[npm test --effort xhigh]"]);
    expect(lines(fx, "reviews")).toEqual(Array(2).fill("[--effort xhigh]"));
  });

  it("gets what it got before without effort in the config, and there is no record", () => {
    const { fx, out } = resolved({});
    expect(lines(fx, "resolver")).toEqual(["[npm test]"]);
    expect(lines(fx, "reviews")).toEqual(["[]", "[]"]);
    expect(out).not.toMatch(/effort/);
    expect(existsSync(join(fx.main, RECORD))).toBe(false);
  });
});
