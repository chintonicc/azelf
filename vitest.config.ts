import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { HOOK_LIMIT_MS, TEST_LIMIT_MS } from "./tests/limits";

/**
 * The `@/` alias the tests were written against, carried over with them. tsconfig
 * declares it for the typechecker; vitest resolves modules itself and needs to
 * be told separately, which is why this file exists at all.
 */
export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
  },
  // The tests under tests/scripts run the real shell scripts in a temp
  // consumer, and every config read starts bun. They take one to three
  // seconds alone and far longer on a busy machine: tests/limits.ts.
  test: {
    testTimeout: TEST_LIMIT_MS,
    hookTimeout: HOOK_LIMIT_MS,
    setupFiles: ["./tests/setup.ts"],
    // How many files run at once. A test here is a row of processes and keeps
    // more than one core busy, so vitest's default, a file on every core but
    // one, takes the whole machine. With other slices running, a signal then
    // reached a process that had not come to its handlers yet.
    maxWorkers: "60%",
  },
});
