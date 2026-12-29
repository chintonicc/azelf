/**
 * Lines of Claude Code's transcripts, copied from real ones of 2.1.340 and
 * 2.1.345: every key as it was, with ids, paths, names and words replaced.
 * `scripts/slice-transcript.ts` says what they show.
 */

const SESSION = "11111111-2222-4333-8444-555555555555";
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const about = {
  userType: "external",
  entrypoint: "cli",
  cwd: "/repo-ticket-40",
  sessionId: SESSION,
  version: "2.1.340",
  gitBranch: "ticket/40",
  dataFlowOn: true,
};
const iso = (at: number) => new Date(at).toISOString();

const answer = (at: number, text: string) => ({
  parentUuid: uuid(1),
  isSidechain: false,
  message: {
    model: "claude-opus-5-5",
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    container: null,
    stop_reason: "tool_use",
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 4, output_tokens: 497, service_tier: "standard" },
  },
  type: "assistant",
  uuid: uuid(2),
  timestamp: iso(at),
  ...about,
});

const errorEntry = (at: number, text: string, more: object) => ({
  parentUuid: uuid(2),
  isSidechain: false,
  type: "assistant",
  uuid: uuid(3),
  timestamp: iso(at),
  message: {
    diagnostics: null,
    id: uuid(4),
    container: null,
    model: "<synthetic>",
    role: "assistant",
    stop_details: null,
    stop_reason: "stop_sequence",
    stop_sequence: "",
    type: "message",
    usage: { input_tokens: 0, output_tokens: 0, service_tier: null },
    content: [{ type: "text", text }],
    context_management: null,
  },
  ...more,
  isApiErrorMessage: true,
  failedResponseHadNoToolCall: true,
  madeBy: "model",
  session_id: SESSION,
  ...about,
});

export const SLEPT =
  "API Error: Your computer went to sleep mid-response. The response above may be incomplete.";
export const LIMIT =
  "You've hit your weekly limit · resets 7am (Europe/Berlin)";

export const line = {
  answer,
  slept: (at: number) =>
    errorEntry(at, SLEPT, {
      apiError: "computer_slept",
      error: "server_error",
      truncatedAfterOutput: true,
      streamCutCause: "stream_suspended",
    }),
  limit: (at: number) =>
    errorEntry(at, LIMIT, {
      requestId: "req_1",
      apiError: "usage_limit_reached",
      error: "rate_limit",
      apiErrorStatus: 429,
      apiErrorType: "rate_limit_error",
    }),
  /** No real one was found; `error` is a class this version has not seen. */
  unseen: (at: number) =>
    errorEntry(at, "Please run /login", { error: "authentication_failed" }),
  user: (at: number, content: unknown) => ({
    parentUuid: uuid(3),
    isSidechain: false,
    promptId: uuid(5),
    type: "user",
    message: { role: "user", content },
    uuid: uuid(6),
    timestamp: iso(at),
    permissionMode: "auto",
    ...about,
  }),
  system: (at: number, subtype: string, more: object) => ({
    parentUuid: uuid(3),
    isSidechain: false,
    type: "system",
    subtype,
    ...more,
    timestamp: iso(at),
    uuid: uuid(7),
    isMeta: false,
    ...about,
  }),
  apiRequest: (at: number) => ({
    type: "api-request",
    sessionId: SESSION,
    id: uuid(8),
    timestamp: iso(at),
    version: "2.1.340",
    querySource: "repl_main_thread",
  }),
  /** What Claude Code goes on writing after a turn that is over. */
  idle: (at: number): object[] => [
    { type: "tools-used", tools: ["Bash"], sessionId: SESSION },
    {
      type: "data-flow-records",
      v: 1,
      sessionId: SESSION,
      records: [{ response_id: "msg_1", listed: [] }],
    },
    line.system(at, "away_summary", { content: "The slice is half built." }),
    {
      type: "last-prompt",
      lastPrompt: "Read .slice-ticket.md",
      leafUuid: uuid(3),
      sessionId: SESSION,
    },
    { type: "mode", mode: "normal", sessionId: SESSION },
    { type: "permission-mode", permissionMode: "auto", sessionId: SESSION },
    { type: "api-request-route", provider: "anthropic", sessionId: SESSION },
    { type: "cost-state", sessionId: SESSION, totalCostUSD: 1.5 },
  ],
};

export const jsonl = (...lines: object[]): string =>
  lines.map((l) => `${JSON.stringify(l)}\n`).join("");

/** A session cut off at `at`, and idle since. */
export const cutOff = (at: number): string =>
  jsonl(line.answer(at - 1000, "Now the"), line.slept(at), ...line.idle(at));

/**
 * A whole transcript for `tokensIn`: how it was started, what it was first told,
 * and per answer its id, the output tokens, the input it read newly and what
 * came from the cache. Two lines per answer, as Claude Code writes one per block.
 */
export function usedTranscript(
  entrypoint: "cli" | "sdk-cli",
  opening: string,
  answers: [id: string, output: number, input: number, cached: number][],
): string {
  const at = Date.parse("2026-12-28T19:35:00.000Z");
  return jsonl(
    { type: "mode", mode: "normal", sessionId: SESSION },
    { ...line.user(at, opening), entrypoint },
    ...answers.flatMap(([id, output, input, cached]) => {
      const said = answer(at, "Done.");
      const entry = {
        ...said,
        entrypoint,
        message: {
          ...said.message,
          id,
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: input - 2,
            cache_read_input_tokens: cached,
            output_tokens: output,
          },
        },
      };
      return [entry, entry];
    }),
  );
}
