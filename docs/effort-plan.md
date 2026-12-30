# The effort level follows the ticket

**Status:** Phase 1 built 2026-12-29; Phase 2 not built, `choose` is refused until it is
**Written:** 2026-12-28

Written so it can be picked up cold. Tick the boxes as they land and add the commit hash
after the heading. Functions are named instead of lines: `slice-run.ts` moves with every ticket.

## Why

Every session runs at one effort level, whatever its ticket is: a typo in the docs and a new tax
rule get the same. The level is fixed in `sessionFlags`, or comes from the user's own settings. On
2026-12-21 a run on consumer-b had to be cut short with the weekly budget at 90 %.

The aim is to spend less on easy tickets without more of them coming back. It will not make a run
much faster: most of a ticket's time goes into the gates.

## What was measured first (2026-12-28)

**Can a model tell an easy ticket from a hard one?** Past tickets were given to a model with a short
question, 28 of consumer-b and 10 of azelf's own.

| asked by | asked about | consumer-b: medium / high / xhigh | azelf: medium / high / xhigh |
| --- | --- | --- | --- |
| Haiku | size | not tried | 0 / 2 / 8 |
| Opus | size | 0 / 26 / 2 | 1 / 6 / 3 |
| Opus | risk | 12 / 14 / 2 | 2 / 2 / 6 |

- **The question decides.** Asked about size, "several files" was enough for `high`, also for a pure
  docs ticket. Asked what a mistake would cost, the choice is plausible: docs, dead code, styling and
  moved text get `medium`; money, tax, data and public routes do not.
- **Haiku is no use here.** It called almost everything hard.
- **`xhigh` at the start is not worth it.** All 28 of consumer-b's tickets had passed every review on
  `high`, also the two the model wanted on `xhigh`.
- **Which level a session gets is easy to miss.** Consumer-b sets `high` in `sessionFlags`. The sessions
  of azelf and consumer-a take the user's own settings: they ran on `xhigh` until the evening of
  2026-12-28, and new ones run on `high` since. How azelf's own tickets do on `high` is not known.
- **One choice costs about 2 cents** at API prices, with a system prompt of one line and no tools. With
  Claude Code's own system prompt it is 10 cents.

**What does a ticket use?** For azelf's tickets 20 to 33, the reviews used about a quarter of the
output tokens and two fifths of the newly read input. A lower level for the session does not touch that
part.

**How often does a review block?** On consumer-b 40 of 691 saved review reports have a BLOCK, 6 %.
That is what `medium` has to be compared with.

**Not known:** how much `medium` saves on a real ticket, and how many more come back. Phase 1
records it; until then this plan is a bet.

## Decisions

- **The dispatcher stays a program.** It asks a model one question per ticket and gets one word and a
  reason. Order, slots, lands and stops stay rules that can be read and tested.
- **A label wins:** `effort:low`, `effort:medium`, `effort:high`, `effort:xhigh`, `effort:max`. Who writes
  the ticket knows it best. Two such labels: the higher one, and the run says so.
- **The model chooses between `medium` and `high` only.** Never `low`, and never above `high`. No
  answer, an unreadable one or a timeout: the default.
- **One level up after a BLOCK.** `medium` goes to `high`, `high` to `xhigh`, and there it ends. A person's
  label is raised too, because it was a guess about the ticket and the BLOCK is a fact.
- **The same level** after a crash, an API error, a wait for the DB lock, and red gates that came in with a
  rebase. None of these says anything about the ticket.
- **Reviews and the resolver run at the default**, never at the ticket's level. They catch what a lower
  level lets through. Since 2026-12-30 `effort.review` can give them a level of their own: consumer-b's
  sessions ran on `high` by a flag and its reviews on the user's `xhigh`, and `default` alone would have
  lowered the reviews without a word.
- **Off unless configured.** Without `effort` in the config, sessions start exactly as today.

## The config

```ts
effort: { default: "high", choose: true }
```

- `default` is the level without a label or a choice, and the one for reviews and the resolver.
- `choose` asks the model. Left out, only labels change the level.
- `effort` together with an `--effort` in `sessionFlags` is a config error that says which one to take out.
- The agent says how a level becomes flags: a new optional `effort(level)` on the agent. `claude` returns
  `--effort <level>`. An agent without it cannot use the option, and the config check says so.
- Claude Code ignores an unknown level with a warning and goes on, so azelf checks the word itself.

## Phase 1 — labels, one level up, and the record

- [x] The option and its checks, `effort(level)` on the agent, the labels.
- [x] `slice-session.sh --effort <level>`. It travels like the other flags, through `.slice-flags` for a
      launcher whose hook starts the session.
- [x] The run says the level and where it comes from when it starts a slice, and `--plan` shows labels.
- [x] One level up after a BLOCK, through `azelf relaunch` and after an edited ticket. The same level in
      the other cases above.
- [x] Reviews and the resolver at the default.
- [x] The record: one line per landed or parked slice in `.slice-reviews/effort.tsv` of the main checkout.
      Date, ticket, level, where it came from, how often it was sent back, minutes, output and newly
      read input tokens of the sessions and of the reviews. The tokens come from the transcripts,
      which azelf reads already (`slice-transcript.ts`); without a transcript the columns are empty.
- [x] README, both copies of `agent/commands/azelf.md`, tests.

## Phase 2 — let the model choose

- [ ] Asked once, when a ticket without an `effort:` label gets its worktree. Not in the plan: most
      tickets start hours later, and their text can change until then.
- [ ] The question about risk from the measurement, with the ticket's text as data.
- [ ] A time limit of a minute. The answer and its reason are printed and kept with the worktree, so a
      restarted dispatcher does not ask again.
- [ ] The record says "chosen".
- [ ] README and tests, with a scripted agent.

## When it stays on

After about 20 landed tickets on `medium`, compare them with those on `high` in the record. It stays if a
ticket on `medium` uses clearly fewer tokens with every repeat counted in, and no more than about one
in ten was sent back. Otherwise `choose` goes back out of the config, and the labels stay.

## Order and cost

One ticket per phase, one after the other: both change `slice-run.ts`. Phase 1 is useful alone. If the
labels show that `medium` saves nothing, Phase 2 is not built.

## Not in this plan

- **A cheaper review.** By the numbers above it is the next larger part of the cost, and its own decision.
- **Another model per ticket.** The same way could carry it later.
- **Choosing by the size of the diff.** That is known only when the work is done.
- **Changing the level of a session that is running.**
