# Image questions in Gemini Live

## Purpose / Big Picture

Learners can ask about a picture from a Gemini Live lesson, with or without
a typed or dictated question. Keep the other providers' behavior unchanged.

## Progress

- [x] 2026-12-17 09:27 UTC — Verified the prior picker, provider boundary and upload contract.
- [x] 2026-12-17 09:38 UTC — Restored the shared input for Gemini and exercised the Live message and draft.
- [x] 2026-12-17 09:44 UTC — Verified the isolated branch, provider selection and frame geometry.

## Surprises & Discoveries

Before the voice ring, the shared input disabled attachments for all Live
sessions. Gemini supports images, but the application lacked image delivery.

## Decision Log

Restore MarkdownFlow's picker and reuse learner uploads. Prepare a bounded
JPEG from each validated file for a single ordered Gemini turn. Preserve
the original URL for history. Keep this feature separate from dictation.

## Outcomes & Retrospective

All 4,319 web tests and 58 standalone browser tests passed locally. The
shared picker and action row kept a 34px frame on desktop and mobile.
Tests inspected the outgoing Gemini frame and the history markers using
local fixtures. A real provider response requires an enabled deployment.

## Context and Orientation

AskBlock owns the draft. LiveVoiceFollowUpInput handles the voice controls.
The Gemini controller queues explicit questions until the socket is ready.

## Plan of Work

Use the shared picker only with the Google provider. Switch the action to
Send for images, keep Stop and discard behavior, and clear on delivery.

## Concrete Steps

Run the AskBlock, learner upload and Live suites under `src/web`. Run
`npm run test:e2e -- e2e/live-voice-session.spec.ts` with Chromium.

## Validation and Acceptance

Check image selection, removal, image-only and mixed turns, discard and
retry. Verify no image controls on other providers and no bytes in history
or analytics. Check the empty and active composer dimensions on mobile.

## Idempotence and Recovery

Ignore stale uploads and duplicate submissions. A failed send preserves
the draft. Revert the change to remove Gemini image input without a migration.

## Interfaces and Dependencies

Use MarkdownFlowInput, useLearnerImages, the existing learner upload route
and the Gemini Live socket. See the [analytics contract](../../product-specs/gemini-live-follow-up-analytics.md).
