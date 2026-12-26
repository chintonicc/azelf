/**
 * Is this failure the network, and so worth trying again?
 *
 * On consumer-b one `gh` call ended a start with a stack trace (`i/o timeout`,
 * then `connection reset by peer`), and a minute later five of five passed. A
 * push that could not connect was reported as origin refusing it, undone and
 * parked. Both are the same class, and every place that talks to a remote asks
 * here: the GitHub adapter, `ciRuns`, and `slice-land.sh` through
 * slice-net-check.ts, so there is one list and it cannot drift.
 *
 * Read from the error text, because that is all `gh` and `git` give. A sign-in
 * problem, a 404 and a rate limit are not on it: trying them again at once
 * changes nothing, and a rate limit is made worse.
 *
 * `gh` is Go, and its HTTP client names a connection it could not make or lost
 * in words of its own; the ones here were checked against the binary (gh 2.94.0).
 * Left out, because GitHub can mean them: `http2: server sent GOAWAY` and
 * `stream error`, which carry a code that may say "too many requests".
 */

const NETWORK_ERRORS: RegExp[] = [
  /i\/o timeout/i,
  /connection reset/i,
  /connection refused/i,
  /connection timed out/i,
  /operation timed out/i,
  /TLS handshake/i,
  /SSL_ERROR_SYSCALL/i,
  /\bEOF\b/i,
  /no such host/i,
  /could not resolve host/i,
  /failed to connect to/i,
  /network is unreachable/i,
  /can't assign requested address/i,
  // Go's and ssh's `connect`: "connect: no route to host", "connect to host …".
  /\bconnect\b.*: (?:no route to host|host is down|network is down)/i,
  /http2: client conn(?:ection)? (?:could not be established|lost|not usable|is closed)/i,
  /http: server closed idle connection/i,
  /use of closed network connection/i,
  /write: broken pipe/i,
  // What `gh` prints in place of every DNS error, "no such host" included.
  /^error connecting to \S+\s+check your internet connection/im,
  /HTTP 50[234]/i,
  /the remote end hung up/i,
  /RPC failed/i,
];

export function isNetworkError(text: string): boolean {
  return NETWORK_ERRORS.some((re) => re.test(text));
}

/**
 * Seconds between tries, for `gh` and for the CI gate. Three retries over half a
 * minute: long enough for a blip, short enough not to be mistaken for a hang.
 */
export const NET_RETRY_SECONDS = [2, 8, 20];
