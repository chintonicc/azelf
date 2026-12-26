import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { endedOnApiError } from "../../scripts/slice-transcript";
import { LIMIT, SLEPT, cutOff, jsonl, line } from "./transcripts";

const dir = mkdtempSync(join(tmpdir(), "azelf-transcript-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const read = (text: string) => {
  const path = join(dir, "s.jsonl");
  writeFileSync(path, text);
  return endedOnApiError(path);
};
const at = Date.parse("2026-12-09T22:30:58.668Z");

describe("a transcript that ends on an API error", () => {
  it("names a cut response, whatever Claude Code writes after it", () => {
    expect(read(cutOff(at))).toEqual({ at, text: SLEPT, passing: true });
  });

  it("tells a reached limit, and a class it has not seen, from a cut one", () => {
    const limit = jsonl(
      line.limit(at),
      line.system(at, "informational", {
        content: "Usage limit reached · set to continue automatically at 7am",
        level: "notice",
      }),
      line.system(at, "turn_duration", { durationMs: 335 }),
    );
    expect(read(limit)).toEqual({ at, text: LIMIT, passing: false });
    expect(read(jsonl(line.unseen(at)))?.passing).toBe(false);
  });

  it("finds it at the end of a transcript longer than it reads", () => {
    const long = jsonl(line.answer(at, "x".repeat(3_000_000)));
    expect(read(long + cutOff(at))?.text).toBe(SLEPT);
  });

  it.each([
    ["was told to go on", line.user(at + 1, "go on")],
    [
      "was woken by a background task",
      line.user(at + 1, "<task-notification>\n</task-notification>"),
    ],
    ["asks again by itself", line.apiRequest(at + 1)],
    [
      "is retrying",
      line.system(at + 1, "api_error", { retryInMs: 32883, retryAttempt: 9 }),
    ],
    ["answered since", line.answer(at + 1, "Done.")],
  ])("is null when the session %s", (_, next) => {
    expect(read(cutOff(at) + jsonl(next))).toBeNull();
  });

  it("does not take the words for the error", () => {
    const quoted = jsonl(line.slept(at));
    expect(read(jsonl(line.answer(at, SLEPT)))).toBeNull();
    expect(read(jsonl(line.answer(at, quoted)))).toBeNull();
    expect(
      read(jsonl(line.user(at, [{ type: "tool_result", content: quoted }]))),
    ).toBeNull();
  });

  it("is null for a line still being written, another format, and no file", () => {
    expect(read(`${cutOff(at)}{"type":"assis`)).toBeNull();
    expect(read("not a transcript\n")).toBeNull();
    expect(read("{}\n")).toBeNull();
    expect(read("")).toBeNull();
    expect(endedOnApiError(join(dir, "none.jsonl"))).toBeNull();
  });
});
