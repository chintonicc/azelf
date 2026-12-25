/**
 * When a hanging test is given up. The only place these numbers are written.
 *
 * They decide nothing about what is tested, and cost nothing while a test
 * passes, so they are far above what a busy machine needs. The tests run the
 * real scripts, and with several slices on one machine a wait that takes a
 * second alone has taken more than twenty, which turned a finished slice red.
 *
 * A wait that is part of what a test checks (something must NOT happen within
 * three seconds) is not one of these, and keeps its number in the test.
 */

/** One wait for something that has to happen: an output line, a file, a pid. */
export const WAIT_LIMIT_MS = 120_000;

/**
 * The same for a wait in a shell loop with `sleep 0.1` in it, as a count of
 * rounds. Half as long, because each round also starts a process, and because
 * the test waits for the loop.
 */
export const WAIT_POLLS = WAIT_LIMIT_MS / 200;

/**
 * One test. Several times a wait's, so a wait that runs out says what it was
 * waiting for before vitest ends the test without a word. No test passes a
 * limit of its own: it would override this one.
 */
export const TEST_LIMIT_MS = 5 * WAIT_LIMIT_MS;

/**
 * One `beforeEach` or `afterEach`. The ones that stop a dispatcher wait for
 * the round it is in, which is a wait like any other.
 */
export const HOOK_LIMIT_MS = 2 * WAIT_LIMIT_MS;
