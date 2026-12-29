import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Consumer, commitIn, fakeSession, makeConsumer } from "./fixture";
import { sessions } from "./runFixture";

/** What the two files about `startCheck` share. */

export const args = (...more: string[]) => ["-y", "--interval", "1", ...more];

/**
 * A check a test steers: `no-<ticket>` beside the main checkout is a script that
 * answers for that ticket, and without one it may start. Who was asked about is
 * in `asked`, and the text each got in `text-<ticket>`.
 */
export const CHECK = `echo "$SLICE_TICKET" >> ../asked
cat > "../text-$SLICE_TICKET"
if [ -e "../no-$SLICE_TICKET" ]; then . "../no-$SLICE_TICKET"; fi
`;
export const checkedBy = (command: string[]) =>
  `startCheck: ${JSON.stringify(command)},`;
export const CONFIG = checkedBy(["bash", "-c", CHECK]);

export const refuse = (fx: Consumer, id: string, script: string) =>
  writeFileSync(join(fx.root, `no-${id}`), `${script}\n`);
export const allow = (fx: Consumer, id: string) =>
  rmSync(join(fx.root, `no-${id}`));
export const askedAbout = (fx: Consumer) =>
  existsSync(join(fx.root, "asked"))
    ? readFileSync(join(fx.root, "asked"), "utf8").trim().split("\n")
    : [];

export const NEEDS =
  "echo 'legal/terms.md needs a line in approvals.txt'; exit 1";

/** Nothing has a worktree yet. */
export const fresh = (configExtra = CONFIG, ids = ["41"]) => {
  const fx = makeConsumer({ remote: true, agent: ["true"], configExtra });
  for (const id of ids) fx.setTicket(id, {});
  return fx;
};

/** #40 is running, and #41 and #42 are ready. */
export const wave = (configExtra = CONFIG) => {
  const fx = makeConsumer({
    worktrees: [40],
    remote: true,
    agent: ["true"],
    launch: true,
    startingGraceMs: 500,
    configExtra,
  });
  commitIn(fx.wt(40), "a.txt", "a\n", "feat: a");
  sessions.push(fakeSession(fx, 40));
  for (const id of ["40", "41", "42"]) fx.setTicket(id, {});
  return fx;
};
