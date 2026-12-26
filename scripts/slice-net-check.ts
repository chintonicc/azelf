/**
 * The shell's way to ask slice-net.ts: the text on stdin, exit 0 for a network
 * failure and 1 for anything else. Only ever asked after a failure, so it costs
 * nothing on the ordinary path.
 *
 * A file of its own because index.ts reaches slice-net.ts, so a consumer's
 * `tsc` checks it, and `import.meta.main` is an error under `@types/node` 20.
 */

import { readFileSync } from "node:fs";
import { isNetworkError } from "./slice-net";

process.exit(isNetworkError(readFileSync(0, "utf8")) ? 0 : 1);
