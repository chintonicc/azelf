/**
 * What a session hands on to everything it runs, the suite included.
 *
 * A slice session runs the gates itself, so the tests inherit its environment,
 * and the scripts a test starts inherit it from there. They would then see the
 * outer session's ports, the name its shim was called by, and its order not to
 * retitle the tab: a red test in every slice, and a green one for the
 * dispatcher, which has none of it.
 *
 * By prefix, not by name, so a variable that is added later is covered too:
 * `SLICE_` and `AZELF_` are azelf's own, `CLAUDE` is what `slice-session.sh`
 * sets for the agent and what the agent sets for its commands. A test that
 * wants one of them sets it.
 */
export const isSessionVar = (name: string) =>
  /^(SLICE_|AZELF_|CLAUDE)/.test(name);

/** Takes them out of this environment, in place. */
export function dropSessionVars(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    if (isSessionVar(name)) delete env[name];
  }
}
