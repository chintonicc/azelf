import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AZELF,
  type Consumer,
  type Dispatcher,
  commitIn,
  git,
  makeConsumer,
  sh,
  startDispatcher,
} from "./fixture";

/** What the tests of a run that cannot go on share, and those of a launcher that fails. */

const ARGS = ["--auto", "-y", "--no-review", "--interval", "0.5"];
const DONE = "./scripts/slice-done.sh";
export const WORKS = `n=\${PWD##*-}; echo a > a$n.txt; git add a$n.txt; git commit -qm "feat: $n"; ${DONE}`;

export const make = (opts: Parameters<typeof makeConsumer>[0] = {}) =>
  makeConsumer({
    remote: true,
    launch: true,
    startingGraceMs: 500,
    agent: ["bash", "-c", WORKS, "agent"],
    ...opts,
  });

export const start = (
  fx: Consumer,
  args: string[],
  env: Record<string, string> = {},
) => startDispatcher(fx, [...ARGS, ...args], { env });

export const count = (d: Dispatcher, text: string) =>
  d.output().split(text).length - 1;

export const landed = (fx: Consumer) =>
  git(fx.main, "log", "--format=%s")
    .split("\n")
    .filter((l) => l.startsWith("feat: "))
    .sort();

export const moreRounds = async (d: Dispatcher, n: number) => {
  const want = count(d, " running · ") + n;
  await d.until(new RegExp(`( running · [\\s\\S]*){${want}}`));
};

/** #n is done, and waits for its land. */
export const done = (fx: Consumer, n: number) => {
  commitIn(fx.wt(n), `a${n}.txt`, "a\n", `feat: ${n}`);
  sh(fx.wt(n), DONE);
};

/**
 * The launches of the tickets named in `../broken` end before slice-session.sh
 * does anything, as under a launcher that does not work. `all` is every ticket.
 * Returns what repairs it.
 */
export const breakLaunches = (fx: Consumer, which: string) => {
  const broken = join(fx.root, "broken");
  writeFileSync(broken, `${which}\n`);
  writeFileSync(
    join(fx.main, "scripts", "slice-session.sh"),
    `#!/usr/bin/env bash
if [[ " $* " != *" --prep-only "* ]] && grep -qxE "all|$1" "${broken}" 2>/dev/null; then exit 1; fi
exec "${join(AZELF, "scripts", "slice-session.sh")}" "$@"
`,
  );
  git(fx.main, "commit", "-qam", "break the launches");
  return () => rmSync(broken);
};
