import { afterEach } from "vitest";
import { dropSessionVars } from "./env";

// Here and not in the fixture's own calls: this runs before a test file's
// imports, so it holds for the scripts read at import, for the tests that
// build no fixture, and for every `...process.env` a test passes on.
dropSessionVars(process.env);

/**
 * One turn of the event loop after every test.
 *
 * Most tests here are synchronous: they block the worker in `spawnSync`, and
 * between two of them only promises run. The worker then never reads vitest's
 * answers to its own calls, and once such a row of tests lasts 60 s vitest
 * gives up on one: `Timeout calling "onTaskUpdate"`, exit 1 with every test
 * green. That limit is not configurable, and a busy machine reaches it.
 */
afterEach(
  () =>
    new Promise<void>((r) => {
      setImmediate(r);
    }),
);
