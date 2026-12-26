import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AZELF } from "./fixture";

/**
 * The package ships its `.ts` source, so a consumer's `tsc` checks every file
 * index.ts reaches, type imports included, and `skipLibCheck` does not cover
 * them. This repo's own typecheck has `@types/bun` and cannot see what a
 * project without it sees: eight errors on consumer-a, out of files it does not
 * own.
 *
 * The package is copied, not linked: tsc follows a link back to this checkout,
 * and an import of "bun" would find the types in its node_modules.
 */
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "azelf-types-")));
  const pkg = join(root, "node_modules", "@chintonicc", "azelf");
  mkdirSync(pkg, { recursive: true });
  for (const f of ["index.ts", "package.json", "scripts"])
    cpSync(join(AZELF, f), join(pkg, f), { recursive: true });
  mkdirSync(join(root, "node_modules", "@types"));
  symlinkSync(
    join(AZELF, "node_modules", "@types", "node"),
    join(root, "node_modules", "@types", "node"),
  );
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        lib: ["ES2023"],
        module: "Preserve",
        moduleResolution: "Bundler",
        types: ["node"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      files: ["slice.config.ts"],
    }),
  );
  // The two expected errors are the test's own check: the first is gone when
  // Bun's types got in after all, the second when SliceConfig became `any`.
  writeFileSync(
    join(root, "slice.config.ts"),
    `import { type SliceConfig, type TabTitleInfo, exitCode, github } from "@chintonicc/azelf";
// @ts-expect-error
void Bun;
// @ts-expect-error
export const wrong: SliceConfig = { baseBranch: 1 };
export default {
  tracker: github(),
  baseBranch: "main",
  branchPattern: "ticket/{n}",
  worktreeDir: "../{repo}-ticket-{n}",
  readyLabel: "ready-for-agent",
  exclusiveLockPaths: [],
  provisionCopy: [],
  gates: [exitCode(["true"])],
  tabTitle: ({ ref, title }: TabTitleInfo) => \`\${ref} \${title}\`,
  startPrompt: "#{n}",
} satisfies SliceConfig;
`,
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const tsc = (...args: string[]) => {
  const bin = join(AZELF, "node_modules", "typescript", "bin", "tsc");
  const r = spawnSync(
    process.execPath,
    [bin, "--pretty", "false", "-p", root, ...args],
    { cwd: root, encoding: "utf8" },
  );
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

it("type-checks in a consumer with @types/node and no @types/bun", () => {
  expect(tsc()).toEqual({ code: 0, out: "" });
});

/**
 * Such a file ends in `if (import.meta.main)`. That is an error under
 * `@types/node` 20 and none under the version installed here, so the run above
 * cannot see it.
 */
it("reaches no file that is also a command", () => {
  const files = tsc("--listFilesOnly")
    .out.split("\n")
    .filter((f) => f.includes("/@chintonicc/azelf/"));

  expect(files.map((f) => basename(f))).toContain("slice-config-types.ts");
  expect(
    files.filter((f) =>
      /^if \(import\.meta\.main\)/m.test(readFileSync(f, "utf8")),
    ),
  ).toEqual([]);
});
