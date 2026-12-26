import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WAIT_LIMIT_MS } from "../limits";
import {
  type Consumer,
  endConsumer,
  git,
  makeConsumer,
  runDispatcher,
  sh,
  startDispatcher,
} from "./fixture";

/**
 * `endConsumer`: what a test started does not outlive it. A session that did
 * wrote into the folder while it was being removed, and turned a test red
 * whose every assertion had passed.
 */

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The pid a process of the test wrote to `name`, once it is there. */
const pidIn = async (c: Consumer, name: string) => {
  const file = join(c.root, name);
  const end = Date.now() + WAIT_LIMIT_MS;
  while (!existsSync(file) || !readFileSync(file, "utf8").endsWith("\n")) {
    if (Date.now() > end) throw new Error(`nothing wrote ${name}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return Number(readFileSync(file, "utf8"));
};

it("ends a session a finished dispatcher started, with its agent's children", async () => {
  const c = makeConsumer({
    remote: true,
    agent: ["bash", "-c", "sleep 600 & echo $! > ../child; wait"],
    launch: true,
  });
  c.setTicket("41", {});
  runDispatcher(c, ["-y", "--once", "41"]);
  const child = await pidIn(c, "child");
  const session = await pidIn(c, "repo-ticket-41/.slice-live");
  expect(alive(session)).toBe(true);

  await endConsumer(c);

  expect(alive(session)).toBe(false);
  expect(alive(child)).toBe(false);
  expect(existsSync(c.root)).toBe(false);
});

it("ends a dispatcher in a gate that never ends, and the gate", async () => {
  const c = makeConsumer({
    worktrees: [40],
    remote: true,
    gate: ["bash", "-c", "echo $$ > ../gate; while :; do sleep 0.1; done"],
  });
  writeFileSync(join(c.wt(40), "a.txt"), "a\n");
  git(c.wt(40), "add", "a.txt");
  git(c.wt(40), "commit", "-qm", "feat: a");
  sh(c.wt(40), "./scripts/slice-done.sh");
  const d = startDispatcher(c, ["-y", "--interval", "1", "40"]);
  const gate = await pidIn(c, "gate");

  await endConsumer(c);

  expect(alive(d.pid)).toBe(false);
  expect(alive(gate)).toBe(false);
  expect(existsSync(c.root)).toBe(false);
});
