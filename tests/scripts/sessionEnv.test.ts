import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dropSessionVars, isSessionVar } from "../env";
import { AZELF } from "./fixture";

/**
 * The suite runs inside slice sessions, whose environment must not reach the
 * scripts under test: tests/env.ts, called from tests/setup.ts.
 */
describe("a slice session's environment", () => {
  it("is dropped, and nothing else is", () => {
    const env = {
      PATH: "/bin",
      HOME: "/home/x",
      CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
      SLICE_PORT_BASE: "41000",
      AZELF_INVOKED_AS: "./scripts/slice-gates.sh",
    };
    dropSessionVars(env);
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/x" });
  });

  it("covers every variable a script exports", () => {
    const dir = join(AZELF, "scripts");
    const exported = readdirSync(dir)
      .filter((f) => f.endsWith(".sh"))
      .flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n"))
      .filter((line) => /^\s*export\s/.test(line))
      .flatMap((line) => [...line.matchAll(/\b([A-Z][A-Z0-9_]*)=/g)])
      .map((m) => m[1] as string);
    expect(exported).toContain("CLAUDE_CODE_DISABLE_TERMINAL_TITLE");
    expect(exported).toContain("SLICE_PORT_BASE");
    // One listed here is a new kind of name: add it to isSessionVar, or a
    // suite run inside a session sees it.
    expect(exported.filter((name) => !isSessionVar(name))).toEqual([]);
  });
});
