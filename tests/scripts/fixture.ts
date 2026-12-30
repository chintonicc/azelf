import {
  type ChildProcess,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterAll, afterEach } from "vitest";
import { EXCLUDE_BLOCK } from "../../scripts/slice-init";
import { WAIT_LIMIT_MS } from "../limits";

/**
 * A throwaway consumer checkout the shell scripts can run in for real: a git
 * repo with the shims, a `slice.config.ts`, optionally a bare `origin`, and
 * linked worktrees on `ticket/<n>` branches.
 *
 * Built by hand rather than through `init`, because `init`'s starter config
 * imports the package by name and a temp dir has no node_modules; this one
 * imports it by absolute path. The shims are the same one-liners `init` would
 * write, pointed at this checkout.
 *
 * The tracker is a fake that reads every ticket from `ticketsFile` on every
 * call, so a test can edit or close one while a dispatcher is running
 * (`setTicket`). It records every close into `closeFile` as
 * `<id>\n<comment>` and marks the ticket closed — so a test can read back
 * what a land wrote to the ticket without a network, and `slice-land.sh`'s
 * close step succeeds instead of printing a gh error.
 *
 * Two switches stand in for a network that comes and goes, each a file in
 * the fixture root: while `tracker-down` exists, `get` and `body` throw as
 * the GitHub adapter does (only for the ticket it names, when it names one);
 * while `close-fails` exists, `close` throws. A third stands in for a machine
 * that sleeps mid-call: while `tracker-held` exists, `get` and `body` wait
 * (only the one it names, when it names one).
 */
export const AZELF = resolve(__dirname, "..", "..");

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "-C", cwd, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

export const sh = (cwd: string, script: string): string =>
  execFileSync("bash", ["-c", `set -euo pipefail\n${script}`], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

/**
 * Like `sh`, for a script that is allowed to fail: the exit status and both
 * streams joined, in the order a terminal would show them, so a refusal's
 * stderr text can be asserted on next to its stdout.
 */
export const shResult = (
  cwd: string,
  script: string,
): { ok: boolean; out: string; code: number; stdout: string } => {
  const r = spawnSync("bash", ["-c", `set -euo pipefail\n${script}`], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: r.status === 0,
    out: `${r.stdout}${r.stderr}`,
    code: r.status ?? -1,
    stdout: r.stdout,
  };
};

/** Commits one file with this text. */
export const commitIn = (
  cwd: string,
  file: string,
  text: string,
  msg: string,
) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", msg);
};

/** A pid nothing is running under any more. */
export const deadPid = (): number =>
  Number(spawnSync("bash", ["-c", "echo $$"], { encoding: "utf8" }).stdout);

export type Consumer = {
  /** The temp dir everything lives under. */
  root: string;
  /** The main checkout, on `main`. */
  main: string;
  /** Where the fake tracker writes closes. */
  closeFile: string;
  /** Where the fake tracker reads tickets: `{ "<id>": { title?, body?, state? } }`. */
  ticketsFile: string;
  /** Change what the fake tracker answers for one ticket from now on. */
  setTicket: (id: string, patch: FakeTicket) => void;
  /** Make the fake tracker's reads throw (only those of the ticket named), or answer again. */
  trackerDown: (down: boolean | string) => void;
  /** Make the fake tracker's `close` throw, or work again. */
  closeFails: (fails: boolean) => void;
  /** Make the fake tracker's reads wait until released (only `get` or only `body` when named), or release them. */
  trackerHeld: (held: boolean | "get" | "body") => void;
  /** A linked worktree's path, by ticket number. */
  wt: (n: number) => string;
  /** The DB lock's claim dir and log, in the common git dir. */
  lockDir: string;
  lockLog: string;
};

export type FakeTicket = {
  title?: string;
  body?: string;
  state?: "open" | "closed";
  /** Labels besides `ready`. */
  labels?: string[];
  /** `false` takes the `ready` label off, and the ticket out of `listReady`. */
  ready?: boolean;
  /** What the fake tracker's `children` answers for this ticket. */
  children?: string[];
  /** The tracker's own edges; `addBlocker` (`--sync-edges`) appends here. */
  blockedBy?: string[];
  /** What `thread` answers, under `threads`. */
  comments?: { author: string; at: string; body: string }[];
  /** `thread` throws for this one, under `threads`, and `blocking`, under `blocking`. */
  unreadable?: boolean;
};

export function makeConsumer(opts: {
  lockPaths?: string[];
  /** Ticket numbers to add worktrees for, on `ticket/<n>`. */
  worktrees?: number[];
  /** Add a bare `origin` with `main` pushed — slice-land.sh needs one. */
  remote?: boolean;
  /**
   * The agent's `sessionCommand`, written as `custom({ name: "fake", … })`,
   * so `slice-session.sh` can launch a real process the test controls. Also
   * commits the `package.json` its `bun install` step needs, with
   * `node_modules` ignored so the worktree still removes cleanly.
   */
  agent?: string[];
  /**
   * argv prefixes for the agent's headless `resolve` and `review`; the prompt
   * is appended as the last argument, as `claude -p` takes it. Either one
   * gives the config a fake agent even without `agent`, with `true` as its
   * session command, so a dispatcher run never looks for a real binary.
   */
  resolve?: string[];
  review?: string[];
  /**
   * The config's `effort.default`. The fake agent then has an `effort(level)`,
   * which gives `--effort <level>`, and a headless one gets the two words last.
   */
  effort?: string;
  /** The config's `effort.review`, beside `effort`. */
  effortReview?: string;
  /** One landing gate, as `exitCode(gate)`; none when absent. */
  gate?: string[];
  /** The gate's `retries`. */
  gateRetries?: number;
  /** The gate's `when`, written as given: a bad value is for the config check. */
  gateWhen?: unknown;
  /** The gate's `atCommit`, written as given. */
  gateAtCommit?: unknown;
  /** What the fake tracker answers for every ticket, or by id. */
  title?: string;
  titles?: Record<string, string>;
  body?: string;
  /** Raw lines added to the config object, e.g. `tabTitle: false,`. */
  configExtra?: string;
  /**
   * The fake tracker has `blocking`: who waits for a ticket, read off every
   * ticket's `blockedBy`. Each ask is a line in `blocking-asked` in the root.
   * `"down"`: it cannot be reached, while the other reads answer.
   */
  blocking?: true | "down";
  /** The fake tracker has `thread`, so a prep writes `.slice-refs.md`. */
  threads?: boolean;
  /** The config's `startPrompt`; `"x"` when absent. */
  startPrompt?: string;
  /**
   * Start sessions for real: a launcher that spawns each session's command
   * in its worktree, detached, where `manual()` only prints it. For the
   * tests that need `slice-session.sh` itself to run after a prep.
   *
   * `"asleep"` spawns the stand-in `asleepSession` runs instead, with the
   * session's arguments: a start that never gets as far as its claim.
   */
  launch?: boolean | "asleep";
  /**
   * The start window `launch`'s launcher declares: 5 s when absent. A session
   * that is over before a round has seen it holds its slice until the window
   * ends, so a test that waits for such a land passes a short one.
   */
  startingGraceMs?: number;
}): Consumer {
  // Resolved, because git prints worktree paths canonicalized and macOS's
  // tmpdir is a symlink.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "azelf-fx-")));
  // Before anything below can throw, so that a half-built one is ended too.
  homes.set(root, newHome(root));
  // The land lock is keyed by the remote under ~/.azelf/locks; under the
  // fixture's root instead, so a test leaves nothing in the real home and
  // every process the test starts (they inherit this environment) agrees.
  process.env.AZELF_LOCKS_DIR = join(root, "locks");
  const main = join(root, "repo");
  const closeFile = join(root, "closes.txt");
  const ticketsFile = join(root, "tickets.json");
  const lockPaths = opts.lockPaths ?? [];
  const tickets: Record<string, FakeTicket> = {};
  for (const [id, title] of Object.entries(opts.titles ?? {})) {
    tickets[id] = { title };
  }
  writeFileSync(ticketsFile, JSON.stringify(tickets));
  mkdirSync(join(root, "asleep"));
  writeFileSync(
    asleepScript(root),
    `while [ -d ${JSON.stringify(root)} ] && [ ! -e ${JSON.stringify(
      join(root, "wake"),
    )} ]; do sleep 0.2; done\n`,
  );

  git(root, "init", "-q", "-b", "main", "repo");
  // Repo-local identity, because the scripts under test run plain `git
  // commit` — the `-c` flags on `git()` above only cover the test's own calls.
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  // Plain two-sided conflict hunks whatever the machine's global config says,
  // because the fake resolver below edits them by pattern.
  git(main, "config", "merge.conflictStyle", "merge");
  // The marker excludes `init` writes, so a worktree holding a session's
  // markers still removes cleanly, as it does in a real consumer.
  writeFileSync(join(main, ".git", "info", "exclude"), EXCLUDE_BLOCK);
  mkdirSync(join(main, "scripts"));
  for (const s of ["slice-config.sh", "db-lock-check.sh"]) {
    writeFileSync(
      join(main, "scripts", s),
      `source ${JSON.stringify(join(AZELF, "scripts", s))}\n`,
    );
  }
  for (const s of [
    "slice-done.sh",
    "slice-finished.sh",
    "slice-land.sh",
    "session-commit.sh",
    "db-lock.sh",
    "slice-session.sh",
    "slice-gates.sh",
    "slice-on-base.sh",
    "slice-refresh.sh",
    "slice-push-main.sh",
  ]) {
    writeFileSync(
      join(main, "scripts", s),
      `#!/usr/bin/env bash\nexec ${JSON.stringify(
        join(AZELF, "scripts", s),
      )} "$@"\n`,
      { mode: 0o755 },
    );
  }
  // The launcher init writes, so the resume line a test reads is the one a
  // consumer sees.
  writeFileSync(
    join(main, "scripts", "azelf"),
    `#!/usr/bin/env bash\nexec bun ${JSON.stringify(
      join(AZELF, "bin", "azelf.ts"),
    )} "$@"\n`,
    { mode: 0o755 },
  );
  const headlessEffort = opts.effort
    ? ', ...(o?.effort ? ["--effort", o.effort] : [])'
    : "";
  const agent =
    opts.agent || opts.resolve || opts.review || opts.effort
      ? `\n  agent: custom({ name: "fake", sessionCommand: ${JSON.stringify(
          opts.agent ?? ["true"],
        )}${
          // The prompt stays $1; the options the dispatcher passes follow it,
          // so a fake can log what it was allowed to run or read.
          opts.resolve
            ? `, resolve: (p, o) => [...${JSON.stringify(
                opts.resolve,
              )}, p, ...(o?.commands ?? [])${headlessEffort}]`
            : ""
        }${
          opts.review
            ? `, review: (p, o) => [...${JSON.stringify(
                opts.review,
              )}, p, ...(o?.readDirs ?? [])${headlessEffort}]`
            : ""
        }${opts.effort ? ', effort: (l) => ["--effort", l]' : ""} }),
  ${
    opts.effort
      ? `effort: ${JSON.stringify({
          default: opts.effort,
          review: opts.effortReview,
        })},`
      : ""
  }`
      : "";
  // Detached and unreferenced, so a `--once` dispatcher exits while the
  // session it started carries on, as it would in a terminal tab. Its pid is
  // written down, because nothing else leads to it then: `endConsumer`.
  const launcher = opts.launch
    ? `
  launcher: {
    name: "direct",
    starts: "command",
    startingGraceMs: ${opts.startingGraceMs ?? 5_000},
    problem: () => null,
    open: (ss) =>
      ss.map((s) => {
        const session = spawn(${
          opts.launch === "asleep"
            ? `"bash", [${JSON.stringify(
                asleepScript(root),
              )}, ...s.cmd.slice(1)]`
            : "s.cmd[0], s.cmd.slice(1)"
        }, { cwd: s.dir, stdio: "ignore", detached: true });
        if (session.pid) appendFileSync(${JSON.stringify(sessionPids(root))}, \`\${session.pid} \${Date.now()}\\n\`);
        session.unref();
        return \`started \${s.ref}\`;
      }),
  },`
    : "";
  writeFileSync(
    join(main, "slice.config.ts"),
    `import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { custom, exitCode, type SliceConfig, type Tracker, TrackerUnavailable } from ${JSON.stringify(
      join(AZELF, "index.ts"),
    )};
const TICKETS = ${JSON.stringify(ticketsFile)};
const DOWN = ${JSON.stringify(join(root, "tracker-down"))};
const CLOSE_FAILS = ${JSON.stringify(join(root, "close-fails"))};
const HELD = ${JSON.stringify(join(root, "tracker-held"))};
const down = (id: string) => {
  try {
    return ["", id].includes(readFileSync(DOWN, "utf8"));
  } catch {
    return false;
  }
};
const held = (call: string) => {
  try {
    const only = readFileSync(HELD, "utf8");
    return only === "" || only === call;
  } catch {
    return false;
  }
};
const waitWhileHeld = (call: string) => {
  while (held(call)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
};
const unreachable = (what: string): never => {
  throw new TrackerUnavailable(\`gh \${what} failed:\\nPost "https://api.github.com/graphql": EOF\`);
};
type Fake = { title?: string; body?: string; state?: "open" | "closed"; labels?: string[]; ready?: boolean; children?: string[]; blockedBy?: string[]; comments?: { author: string; at: string; body: string }[]; unreadable?: boolean };
const all = (): Record<string, Fake> => JSON.parse(readFileSync(TICKETS, "utf8"));
const ticket = (id: string) => ({
  title: ${JSON.stringify(opts.title ?? "t")},
  body: ${JSON.stringify(opts.body ?? "")},
  state: "open" as const,
  ...all()[id],
});
const tracker: Tracker = {
  name: "Fake",
  idPattern: "^[0-9]+$",
  refTemplate: "#{n}",
  // Only what the tickets file names: an id a test passes on the command line
  // without describing it exists for \`get\`, and is not listed.
  listReady: () =>
    Object.keys(all()).filter((id) => {
      const t = ticket(id);
      return t.state === "open" && t.ready !== false;
    }),
  get: (id) => {
    waitWhileHeld("get");
    if (down(id)) unreachable(\`issue view \${id}\`);
    const t = ticket(id);
    return {
      id,
      title: t.title,
      state: t.state,
      labels: [...(t.ready === false ? [] : ["ready"]), ...(t.labels ?? [])],
      url: "",
    };
  },
  blockers: (id) =>
    (ticket(id).blockedBy ?? []).map((b) => ({ id: b, state: ticket(b).state })),
${
  opts.blocking
    ? `  blocking: (id) => {
    appendFileSync(${JSON.stringify(join(root, "blocking-asked"))}, \`\${id}\\n\`);
    if (${opts.blocking === "down"}) unreachable(\`api blocking \${id}\`);
    if (ticket(id).unreadable) throw new Error(\`gh api blocking \${id} failed:\\nHTTP 404: Not Found\`);
    return Object.keys(all())
      .filter((o) => ticket(o).blockedBy?.includes(id))
      .map((o) => ({ id: o, state: ticket(o).state }));
  },
`
    : ""
}  addBlocker: (id, blockerId) => {
    const next = all();
    next[id] = { ...next[id], blockedBy: [...(next[id]?.blockedBy ?? []), blockerId] };
    writeFileSync(TICKETS, JSON.stringify(next));
  },
  body: (id) => {
    waitWhileHeld("body");
    if (down(id)) unreachable(\`issue view \${id}\`);
    return ticket(id).body;
  },
  children: (id) => ticket(id).children ?? [],${
    opts.threads
      ? `
  thread: (id) => {
    const t = ticket(id);
    if (t.unreadable) throw new Error(\`gh issue view \${id} failed:\\nHTTP 404: Not Found\`);
    return { title: t.title, url: "", body: t.body, comments: t.comments ?? [] };
  },`
      : ""
  }
  parentClaims: () =>
    Object.keys(all())
      .map((id) => ({ id, state: ticket(id).state, body: ticket(id).body }))
      .filter((t) => /^## Parent/m.test(t.body)),
  close: (id, comment) => {
    if (existsSync(CLOSE_FAILS)) unreachable(\`issue close \${id}\`);
    appendFileSync(${JSON.stringify(closeFile)}, \`\${id}\\n\${comment}\\n\`);
    const next = all();
    next[id] = { ...next[id], state: "closed" };
    writeFileSync(TICKETS, JSON.stringify(next));
  },
};
export default {
  tracker,
  baseBranch: "main",
  branchPattern: "ticket/{n}",
  worktreeDir: "../{repo}-ticket-{n}",
  readyLabel: "ready",
  exclusiveLockPaths: ${JSON.stringify(lockPaths)},
  provisionCopy: [],
  gates: ${
    opts.gate
      ? `[exitCode(${JSON.stringify(opts.gate)}, ${JSON.stringify({
          retries: opts.gateRetries,
          when: opts.gateWhen,
          atCommit: opts.gateAtCommit,
        })})]`
      : "[]"
  },
  startPrompt: ${JSON.stringify(opts.startPrompt ?? "x")},${agent}${launcher}${
    // The disk floor is off unless a test sets it: with the default 10 GB, a
    // machine short of space failed every test that preps a worktree.
    /\bminFreeDiskGb\b/.test(opts.configExtra ?? "")
      ? ""
      : "\n  minFreeDiskGb: 0,"
  }${
    // caffeinate is off unless a test sets it: hundreds of dispatcher runs
    // need not each start one.
    /\bkeepAwake\b/.test(opts.configExtra ?? "") ? "" : "\n  keepAwake: false,"
  }${opts.configExtra ? `\n  ${opts.configExtra}` : ""}
} satisfies SliceConfig;
`,
  );
  for (const p of lockPaths) {
    mkdirSync(join(main, p), { recursive: true });
    writeFileSync(join(main, p, ".keep"), "");
  }
  if (opts.agent) {
    writeFileSync(join(main, "package.json"), '{ "name": "fx" }\n');
    writeFileSync(join(main, ".gitignore"), "node_modules/\n");
  }
  git(main, "add", "-A");
  git(main, "commit", "-qm", "init");

  if (opts.remote) {
    git(root, "init", "-q", "--bare", "remote");
    git(main, "remote", "add", "origin", join(root, "remote"));
    git(main, "push", "-q", "-u", "origin", "main");
  }

  const wt = (n: number) => join(root, `repo-ticket-${n}`);
  for (const n of opts.worktrees ?? []) {
    git(main, "worktree", "add", "-q", wt(n), "-b", `ticket/${n}`);
  }
  const setTicket = (id: string, patch: FakeTicket) => {
    const now = JSON.parse(readFileSync(ticketsFile, "utf8"));
    now[id] = { ...now[id], ...patch };
    writeFileSync(ticketsFile, JSON.stringify(now));
  };
  const toggle = (name: string) => (on: boolean) => {
    if (on) writeFileSync(join(root, name), "");
    else rmSync(join(root, name), { force: true });
  };
  return {
    root,
    main,
    closeFile,
    ticketsFile,
    setTicket,
    trackerDown: (on: boolean | string) => {
      if (on === false) rmSync(join(root, "tracker-down"), { force: true });
      else writeFileSync(join(root, "tracker-down"), on === true ? "" : on);
    },
    closeFails: toggle("close-fails"),
    trackerHeld: (on: boolean | "get" | "body") => {
      if (on === false) rmSync(join(root, "tracker-held"), { force: true });
      else writeFileSync(join(root, "tracker-held"), on === true ? "" : on);
    },
    wt,
    lockDir: join(main, ".git", "azelf-db.lock"),
    lockLog: join(main, ".git", "azelf-db.log"),
  };
}

/**
 * What a test started for one consumer. The test may be over long before it
 * is: a `--once` dispatcher returns while the session it started is still
 * starting up, and a failed test leaves a dispatcher in a gate that waits for
 * a file nobody will write any more.
 */
type Home = {
  root: string;
  /** Started by the test itself. */
  children: { child: ChildProcess; dispatcher: boolean }[];
  /**
   * Every process seen so far, by pid, with a time it was running at. A pid is
   * used again once its process is gone, so one that started later than that
   * is a stranger's.
   */
  seen: Map<number, number>;
};

/** The consumers that are not ended yet, by root. */
const homes = new Map<string, Home>();
const newHome = (root: string): Home => ({
  root,
  children: [],
  seen: new Map(),
});

/** Where the launcher writes `<pid> <ms>` for each session it starts. */
const sessionPids = (root: string) => join(root, "session-pids");

/** How long a dispatcher may take to finish its round before it is killed. */
const ROUND_GRACE_MS = 5_000;

type Process = { pid: number; ppid: number; pgid: number; startedAt: number };

/** Everything running on this machine. One that only waits to be reaped is not. */
function processes(): Process[] {
  const r = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(`ps failed: ${r.error?.message ?? r.stderr}`);
  }
  return r.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length > 4 && !f[3]?.startsWith("Z"))
    .map((f) => ({
      pid: Number(f[0]),
      ppid: Number(f[1]),
      pgid: Number(f[2]),
      startedAt: Date.parse(f.slice(4).join(" ")),
    }));
}

/**
 * The pids of what is still running for a consumer, and a note of each in
 * `seen`: the ones known already, their children, and the members of a group
 * one of them leads. A session leads its group, so what it started is found
 * even when the session itself has gone and its children are init's.
 */
function running(home: Home): number[] {
  const pidFile = sessionPids(home.root);
  if (existsSync(pidFile)) {
    for (const line of readFileSync(pidFile, "utf8").split("\n")) {
      const [pid, at] = line.split(" ").map(Number);
      if (pid && at && !home.seen.has(pid)) home.seen.set(pid, at);
    }
  }
  const now = Date.now();
  for (const { child } of home.children) {
    // Not reaped yet, so the pid is still this child's.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      home.seen.set(child.pid, now);
    }
  }
  if (home.seen.size === 0) return [];

  const all = processes();
  const taken = new Set(all.map((p) => p.pid));
  const mine = new Set<number>();
  const isMine = (p: Process) => {
    const at = home.seen.get(p.pid);
    if (at !== undefined && p.startedAt <= at) return true;
    if (mine.has(p.ppid) || mine.has(p.pgid)) return true;
    return home.seen.has(p.pgid) && !taken.has(p.pgid);
  };
  for (let before = -1; before !== mine.size; ) {
    before = mine.size;
    for (const p of all) if (isMine(p)) mine.add(p.pid);
  }
  for (const pid of mine) home.seen.set(pid, now);
  return [...mine];
}

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {
    // Gone in the meantime.
  }
};

/**
 * Kills what is running for a consumer and waits until it is gone. Stopped
 * first, all of it, and only then killed: killed one by one, a process could
 * start another in between, whose parent would then be gone.
 */
async function killAll(home: Home): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  for (;;) {
    let pids = running(home);
    if (pids.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`still running after SIGKILL: ${pids.join(" ")}`);
    }
    for (const stopped = new Set<number>(); ; ) {
      const fresh = pids.filter((pid) => !stopped.has(pid));
      if (fresh.length === 0) break;
      for (const pid of fresh) {
        signal(pid, "SIGSTOP");
        stopped.add(pid);
      }
      pids = running(home);
    }
    for (const pid of pids) signal(pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const exit = (child: ChildProcess) =>
  new Promise<void>((r) => {
    if (child.exitCode !== null || child.signalCode !== null) r();
    else child.once("exit", () => r());
  });

/**
 * Ends a consumer: everything a test started for it, with the processes those
 * started, and then its folder. The one way to remove a consumer. Without
 * the first half a session that is still starting up writes into the folder
 * while it is being removed, and a dispatcher in a gate that never ends
 * outlives the suite.
 *
 * A dispatcher is asked first, because it removes what it keeps outside the
 * folder on its way out. In a gate it does not hear that, hence the grace.
 */
export async function endConsumer({ root }: { root: string }): Promise<void> {
  const home = homes.get(root) ?? newHome(root);
  // While its dispatchers still run: what they started is found through them.
  running(home);
  const asked = home.children.filter(
    ({ child, dispatcher }) =>
      dispatcher && child.exitCode === null && child.signalCode === null,
  );
  if (asked.length > 0) {
    for (const { child } of asked) child.kill("SIGTERM");
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(asked.map(({ child }) => exit(child))),
      new Promise((r) => {
        grace = setTimeout(r, ROUND_GRACE_MS);
      }),
    ]);
    clearTimeout(grace);
  }
  await killAll(home);
  rmSync(root, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
  homes.delete(root);
}

/** Ends every consumer that is not ended yet. */
export async function endConsumers(): Promise<void> {
  for (const home of [...homes.values()]) await endConsumer(home);
}

/**
 * For the consumers a test made and did not end: a second one in the same
 * test, or one no variable of the file's `afterEach` holds.
 */
afterEach(endConsumers);

/**
 * Hands a process the test started by itself to the consumer it belongs to,
 * so that `endConsumer` ends it when the test did not get that far.
 */
export function ownedBy<T extends ChildProcess>(c: Consumer, child: T): T {
  homes.get(c.root)?.children.push({ child, dispatcher: false });
  return child;
}

/**
 * A process the dispatcher takes for ticket `n`'s session: its command line is
 * a `slice-session.sh` with the ticket as an argument, and its pid is in that
 * worktree's `.slice-live`, as a real session writes it. It runs until
 * stopped. A made-up pid in the marker no longer does: the dispatcher reads
 * one that is not a running session as a crash.
 */
export function fakeSession(c: Consumer, n: number): Dispatcher {
  const script = join(c.root, "slice-session.sh");
  writeFileSync(script, "while :; do sleep 0.2; done\n");
  const s = watch(
    spawn("bash", [script, String(n)], {
      cwd: c.root,
      stdio: ["ignore", "pipe", "pipe"],
    }),
    "the fake session",
    c.root,
  );
  writeFileSync(join(c.wt(n), ".slice-live"), `${s.pid}\n`);
  return s;
}

/**
 * A process a test finds and ends by name: an agent at its prompt, usually.
 * The name has the pid of the test process in it, because the files of the
 * suite run side by side, and `pgrep -f` sees what all of them started. It is
 * a `bash` and not a bare `sleep`, whose arguments have no room for a name.
 */
export function idleProcess(does = "while :; do sleep 1; done"): {
  /** Shell code that runs it. With `exec` before it, it replaces the shell. */
  command: string;
  running: () => boolean;
  /** SIGTERM, to it and to nothing else. */
  end: () => void;
} {
  const name = `azelf-idle-${process.pid}-${Date.now()}`;
  return {
    command: `bash -c '${does}' ${name}`,
    running: () => spawnSync("pgrep", ["-f", name]).status === 0,
    end: () => {
      spawnSync("pkill", ["-TERM", "-f", name]);
    },
  };
}

const asleepScript = (root: string) => join(root, "asleep", "slice-session.sh");

/**
 * A `slice-session.sh <n>` that has not claimed its slice and does not get
 * to: no `.slice-live`, as with the start on consumer-b's Backend #227, whose
 * Mac slept right after it began. It runs in `cwd` until `wake` is in the
 * fixture root, or the root is gone.
 */
export function asleepSession(c: Consumer, n: number, cwd: string): void {
  ownedBy(
    c,
    spawn("bash", [asleepScript(c.root), String(n)], {
      cwd,
      stdio: "ignore",
      detached: true,
    }),
  ).unref();
}

const DISPATCHER = join(AZELF, "scripts", "slice-run.ts");

/**
 * A `pmset` that says what `FAKE_PMSET` says, and mains power without it:
 * the run reads `pmset -g batt` on macOS, and a test's output must not depend
 * on whether the machine running it is plugged in. One for every test, first
 * on the dispatcher's PATH.
 */
let pmsetDir: string | undefined;
function fakePmsetDir(): string {
  if (pmsetDir) return pmsetDir;
  const dir = mkdtempSync(join(tmpdir(), "azelf-pmset-"));
  writeFileSync(
    join(dir, "pmset"),
    `#!/bin/sh
if [ -n "$FAKE_PMSET" ] && [ -f "$FAKE_PMSET" ]; then cat "$FAKE_PMSET"; exit 0; fi
echo "Now drawing from 'AC Power'"
`,
  );
  chmodSync(join(dir, "pmset"), 0o755);
  pmsetDir = dir;
  return dir;
}
afterAll(() => {
  if (pmsetDir) rmSync(pmsetDir, { recursive: true, force: true });
  pmsetDir = undefined;
});

/** What `pmset -g batt` prints on battery and on mains power. */
export const PMSET_BATTERY = "Now drawing from 'Battery Power'\n";
export const PMSET_AC = "Now drawing from 'AC Power'\n";

/**
 * The dispatcher's environment: this one, with the repo root pinned to the
 * consumer so nothing inherited from the shell running the tests can point it
 * at another checkout. The round line prints every round, because tests
 * count rounds by it; the one test of its quiet mode sets its own.
 */
const dispatcherEnv = (c: Consumer, env: Record<string, string> = {}) => ({
  ...process.env,
  PATH: `${fakePmsetDir()}:${process.env.PATH ?? ""}`,
  SLICE_REPO_ROOT: c.main,
  SLICE_HEARTBEAT_SECONDS: "0",
  ...env,
});

/**
 * A sleep of the Mac as the dispatcher's clocks show it: the wall clock is
 * ahead by it, and `performance.now()` is not. Stopping the process shows the
 * same to a wait between two rounds and to nothing else, since the second clock
 * goes on. `env` is for the dispatcher, and the file `path` holds how many
 * milliseconds it has slept so far, written by the test or by a gate.
 */
export function sleepingClock(c: Consumer): {
  env: Record<string, string>;
  path: string;
} {
  const path = join(c.root, "slept-ms");
  const preload = join(c.root, "sleeping-clock.ts");
  writeFileSync(
    preload,
    `import { readFileSync } from "node:fs";
const real = Date.now;
Date.now = () => {
  let slept = 0;
  try {
    slept = Number(readFileSync(${JSON.stringify(path)}, "utf8"));
  } catch {}
  return real() + slept;
};
`,
  );
  return { env: { BUN_OPTIONS: `--preload=${preload}` }, path };
}

/**
 * Holds `azelf <verb>` inside its call that starts the child, `before` there is
 * one or `after` it is up and the wrapper has not been handed it yet, until the
 * test calls `release`. The wrapper runs no code of its own while it is held,
 * so a signal sent then has reached it before anything that follows the call.
 * `env` is for `startAzelf`.
 */
export function heldSpawn(
  c: Consumer,
  at: "before" | "after",
): {
  env: Record<string, string>;
  /** Resolves once the wrapper is held. */
  held: () => Promise<void>;
  release: () => void;
  /** The pid of the child, or undefined if none was started. */
  childPid: () => number | undefined;
} {
  const preload = join(c.root, "held-spawn.ts");
  const file = (name: string) => join(c.root, `held-spawn.${name}`);
  writeFileSync(
    preload,
    `import cp from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const real = cp.spawn;
const hold = () => {
  writeFileSync(${JSON.stringify(file("held"))}, "");
  while (!existsSync(${JSON.stringify(file("release"))})) Bun.sleepSync(20);
};
cp.spawn = (...args) => {
  if (${at === "before"}) hold();
  const child = real(...args);
  writeFileSync(${JSON.stringify(file("pid"))}, String(child.pid));
  if (${at === "after"}) hold();
  return child;
};
syncBuiltinESMExports();
`,
  );
  return {
    env: { BUN_OPTIONS: `--preload=${preload}` },
    held: async () => {
      const deadline = Date.now() + WAIT_LIMIT_MS;
      while (!existsSync(file("held"))) {
        if (Date.now() > deadline) throw new Error("azelf started no child");
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    release: () => writeFileSync(file("release"), ""),
    childPid: () =>
      existsSync(file("pid"))
        ? Number(readFileSync(file("pid"), "utf8"))
        : undefined,
  };
}

/**
 * One dispatcher run to completion, from the main checkout — `--once` for a
 * single round. Allowed to fail: a run that parks a slice exits 1, and that
 * is often the assertion.
 */
export function runDispatcher(
  c: Consumer,
  args: string[],
  opts: {
    /** Added to its environment. */
    env?: Record<string, string>;
  } = {},
): { code: number; out: string; stdout: string; ending: string } {
  const r = spawnSync("bun", [DISPATCHER, ...args], {
    cwd: c.main,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: dispatcherEnv(c, opts.env),
  });
  // `out` is stdout THEN stderr, not interleaved: `stdout` alone is what to
  // read a last line from. `ending` is for an assertion's message, where the
  // thing compared is not the output: how the run ended, and all it said.
  return {
    code: r.status ?? -1,
    out: `${r.stdout}${r.stderr}`,
    stdout: r.stdout,
    ending: `the dispatcher ended with exit code ${r.status}${
      r.signal ? `, by ${r.signal}` : ""
    }${r.error ? `, ${r.error.message}` : ""}:\n${r.stdout}${r.stderr}`,
  };
}

export type Dispatcher = {
  /** Everything printed so far, both streams. */
  output: () => string;
  /** Resolves once the output contains this, or rejects on exit or after WAIT_LIMIT_MS. */
  until: (want: string | RegExp) => Promise<void>;
  /** The exit code, once it has exited. */
  exited: Promise<number>;
  /**
   * SIGTERM it if it is still running; resolves with the exit code. What does
   * not end of that within WAIT_LIMIT_MS is killed, with what it started.
   */
  stop: () => Promise<number>;
  /** Its pid. */
  pid: number;
};

/**
 * A dispatcher left running in the background, for tests that change
 * something between its rounds: pass `--interval 1` and wait on `until`.
 * Every test that starts one stops it, finished or not.
 */
export function startDispatcher(
  c: Consumer,
  args: string[],
  opts: {
    /** Another copy of slice-run.ts, for a test that changes its install. */
    dispatcher?: string;
    /** Added to its environment. */
    env?: Record<string, string>;
  } = {},
): Dispatcher {
  return watch(
    spawn("bun", [opts.dispatcher ?? DISPATCHER, ...args], {
      cwd: c.main,
      stdio: ["ignore", "pipe", "pipe"],
      env: dispatcherEnv(c, opts.env),
    }),
    "the dispatcher",
    c.main,
    true,
  );
}

/** `azelf <args…>` from the main checkout, as a person types it. */
export const azelfCli = (c: Consumer, ...args: string[]) => {
  const r = spawnSync("bun", [join(AZELF, "bin", "azelf.ts"), ...args], {
    cwd: c.main,
    encoding: "utf8",
    env: { ...process.env, SLICE_REPO_ROOT: c.main },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

/**
 * `azelf <args…>` left running in the background, through the wrapper as a
 * person types it, from the main checkout. `pid` is the wrapper's: a signal
 * sent there reaches the dispatcher only if the wrapper passes it on.
 */
export function startAzelf(
  c: Consumer,
  args: string[],
  opts: {
    /** Added to its environment. */
    env?: Record<string, string>;
    /**
     * In a process group of its own, as a terminal's foreground job: a
     * signal to `-pid` then reaches the wrapper and the dispatcher, as
     * Ctrl-C does.
     */
    group?: boolean;
  } = {},
): Dispatcher {
  return watch(
    spawn("bun", [join(AZELF, "bin", "azelf.ts"), ...args], {
      cwd: c.main,
      stdio: ["ignore", "pipe", "pipe"],
      env: dispatcherEnv(c, opts.env),
      detached: opts.group ?? false,
    }),
    "azelf",
    c.main,
    true,
  );
}

/**
 * A bash script left running in the background, with the same handle as a
 * dispatcher: for two scripts that have to overlap, like two lands.
 */
export function startScript(cwd: string, script: string): Dispatcher {
  return watch(
    spawn("bash", ["-c", `set -euo pipefail\n${script}`], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    }),
    "the script",
    cwd,
  );
}

/** The consumer a folder belongs to; one of its own for any other folder. */
const homeOf = (dir: string): Home =>
  [...homes.values()].find(
    ({ root }) => dir === root || dir.startsWith(`${root}${sep}`),
  ) ?? newHome(dir);

function watch(
  child: ChildProcess,
  what: string,
  cwd: string,
  dispatcher = false,
): Dispatcher {
  const home = homeOf(cwd);
  home.children.push({ child, dispatcher });
  let out = "";
  child.stdout?.on("data", (d) => {
    out += d;
  });
  child.stderr?.on("data", (d) => {
    out += d;
  });
  let done = false;
  const exited = new Promise<number>((res) =>
    child.on("close", (code) => {
      done = true;
      res(code ?? -1);
    }),
  );
  const seen = (want: string | RegExp) =>
    typeof want === "string" ? out.includes(want) : want.test(out);
  const until = async (want: string | RegExp) => {
    const deadline = Date.now() + WAIT_LIMIT_MS;
    while (!seen(want)) {
      if (done) {
        throw new Error(`${what} exited without printing ${want}:\n${out}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${want}:\n${out}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const stop = async () => {
    if (done) return exited;
    // A script dies of the signal and leaves the command it was in, which
    // holds the output open: `exited` waits for that one too.
    running(home);
    child.kill("SIGTERM");
    const late = setTimeout(() => {
      killAll(home).catch(() => {});
    }, WAIT_LIMIT_MS);
    const code = await exited;
    clearTimeout(late);
    return code;
  };
  return { output: () => out, until, exited, stop, pid: child.pid ?? -1 };
}
