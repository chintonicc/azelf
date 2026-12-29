/**
 * The package's public surface: what a consumer's `slice.config.ts` imports.
 *
 *   import { exitCode, baselineDiff, github, warp } from "azelf";
 *
 * Deliberately NOT re-exported here: anything from `scripts/slice-config.ts`.
 * That module's job is to FIND and load the consumer's config, so it awaits
 * `slice.config.ts` at import time — and `slice.config.ts` imports this file.
 * Re-exporting a value from it would close that circle and deadlock the module
 * graph on the consumer's very first import. A type would be erased before any
 * of that can happen, but the consumer's `tsc` would still check the loader, so
 * the config's types are in `scripts/slice-config-types.ts`.
 */

export type { Agent, Effort, Which } from "./scripts/slice-agent";
export { claude, codex, custom } from "./scripts/slice-agent";

export type {
  CiRunsOptions,
  Flaky,
  Gate,
  GateEnd,
  GateOptions,
  GateResult,
  GatesResult,
} from "./scripts/slice-gates";
export {
  baselineDiff,
  ciRuns,
  exitCode,
  exitCodeOverFiles,
  runGates,
} from "./scripts/slice-gates";

export type {
  Blocker,
  TicketId,
  TicketInfo,
  TicketState,
  TicketThread,
  Tracker,
} from "./scripts/slice-tracker";
export { TrackerUnavailable, github } from "./scripts/slice-tracker";

export type { Launcher, Session, Spawn } from "./scripts/slice-launcher";
export { manual, tmux, warp } from "./scripts/slice-launcher";

export type { SliceConfig, TabTitleInfo } from "./scripts/slice-config-types";
