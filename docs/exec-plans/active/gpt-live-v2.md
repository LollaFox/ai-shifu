# Let students speak and type in one GPT Live dialogue

## Purpose / Big Picture

Implement [fork spec #37](https://github.com/LollaFox/ai-shifu/issues/37) and
its seven tickets. A learner can finish a thought through an acknowledgment,
switch to typing, hear the reply and reopen exactly the displayed dialogue.

## Progress

- [x] 2026-12-17 08:31 UTC — Isolated fork baseline `3bc2e6fac`, reviewed tickets and the pinned Codex source.
- [x] 2026-12-17 08:36 UTC — Defined the [analytics contract](../../product-specs/gemini-live-follow-up-analytics.md) and reproduced the read-only composer.
- [x] 2026-12-17 08:49 UTC — Verified dialogue, typed input and account ownership through browser and server tests.
- [x] 2026-12-17 08:56 UTC — Exercised failed registration, resumed indexing and the authorization deadline during slow handover.
- [ ] 2026-12-17 08:58 UTC — Complete repository checks and independent review.

## Surprises & Discoveries

The Live transport supplies timed fragments. Codex also receives speaker
completion. The browser needs separate local estimates. A data-channel
receipt can arrive after speech. The client must keep listening while a
receipt is outstanding.

## Decision Log

- Port the active speaker slots, append-only final suffix and typed
  boundary from [Codex](https://github.com/openai/codex/blob/e60b55735945164ca1680d3c9d94c7ed8fdce86b/codex-rs/core/src/realtime_history.rs).
  Preserve the lesson's audible typed replies. Each student entry opens an
  exchange with zero or more teacher messages.
- Start fixes the initial context. A later question is serialized behind
  setup. Only an oversized formatted update needs a replacement. Keep the
  20-message history window. Startup token budgeting and crash recovery
  remain separate work.
- Keep service capacity accounting independent from current account
  ownership. Count three successful long-question replacements in a rolling
  15 minutes for each student account across all courses and devices.

## Outcomes & Retrospective

The learner loopback exercises real Chromium media and a simulated provider.
The server suite includes isolated Redis concurrency and MySQL persistence.
The full web unit suite passed 4,332 tests. The baseline type check includes
eight unrelated errors in navigation and lesson tests.

Local synthetic speech produced an 832 ms mid-question pause, a 640 ms
teacher clause break and a 422 ms acknowledgment. The starting thresholds
are 1,200 ms of measured learner quiet (480 ms after terminal punctuation),
720 ms for the teacher and 320 ms of grace after a caption. Playback
suppression checks 220 ms of decoded silence independently. Missing
samples cannot prove silence. These are estimates. Longer natural pauses
and continuous audio across an interruption still need provider evaluation.
No paid calls were made. The update tokenizer assumes o200k_base. No
startup token budget, compression or crash recovery was added.

## Context and Orientation

The learner composer lives under `src/web/src/app/c/[[...id]]/components/chat`.
The GPT controller, WebRTC peer, transcript and ordered writer live under
`src/web/src/components/live-follow-up`. The learn service in
`src/api/flaskr/service/learn` owns admission, history and the provider.

## Plan of Work

Use the existing ordered writer and history reader for #38. Separate
reservations from active ownership for #39. Replay overlapping speech and
interruptions for #40–41. Enable typed starts and updates for #42–43 and
connect the replacement operation to both ends for #44.

## Concrete Steps

Run focused Jest and pytest tests in the corresponding package directories.
Run `npm run test:e2e -- live-voice-session.spec.ts` from `src/web` for the
loopback media flow. Check type errors against baseline, run full suites,
then run repository harness, boundary checks and hooks.

## Validation and Acceptance

Reopen unanswered questions, repeated replies and interrupted answers in
display order. Compare actual microphone tracks, audible playback, typed
payloads, connection counts and recovered drafts. Race student starts and
last-slot reservations in isolated state. Keep Gemini and written courses
working. Use synthetic speech for timing and record any unverified cases.

## Idempotence and Recovery

Match saves by session, exchange and message identity. Look up ambiguous
operations by request ID. Refusal leaves the old call usable. Failure after
handover ends the call and retains the draft for manual Send.

## Interfaces and Dependencies

Use the existing Live REST and WebRTC transports, adding initial question,
replacement and registration fields. Size the complete formatted
`session.thinking.append` content with the o200k_base tokenizer. Keep
receipts, actual playback, analytics and durable saves independent.
