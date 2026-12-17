---
title: Dictation in the follow-up composer
status: implemented
owner_surface: shared
last_reviewed: 2026-12-17
canonical: true
---

# Dictation in the follow-up composer

Dictation lets a learner enter a question by speaking. Voice Chat starts a
conversation with the teacher. The learner can choose either action from an
empty follow-up input when the lesson offers Voice Chat. Only one action can
own the microphone at a time.

## What the learner sees

| State | Input area | Microphone position | Rightmost action |
| --- | --- | --- | --- |
| Empty draft | Usual placeholder | Outline mic starts dictation | Start Voice Chat when available, otherwise the usual Send control |
| Draft with text | Editable question | Outline mic adds speech | Send |
| Dictating | A waveform fills the text area. No timer or live text | Square Stop finishes into a draft | Send finishes and submits once |
| Transcribing | Show progress and keep X available to discard | Hide Stop | Disable Send |
| Voice Chat | Existing conversation controls | Filled mic mutes the learner. Crossed mic unmutes | X ends the conversation |

Text and Live lessons use the same rounded 34px single-line frame. The frame
keeps its current size through microphone setup, recording and transcription,
including when a draft wraps or contains images. The discard button takes
the upload position, Stop takes the microphone position and Send stays on
the right in left-to-right layouts.

The waveform responds only to the learner's microphone. A pause leaves the
recording open. The outlined X on the left discards the recording and restores
the draft and cursor selection. During transcription, X cancels delivery of
the result, including a pending Send. The square stops recording and returns
editable text. The arrow waits for the complete transcript and submits it
through the usual text path. A learner who needs to check a name or a
formula can use Stop first.

Starting Voice Chat hides Dictate. Muting leaves the teacher audible and keeps
Dictate hidden. Ending the conversation restores the outline mic. A lesson
that accepts only written questions can offer dictation without a Voice Chat
button. Dictating alone never asks the teacher a question.

A typed exchange can keep the Live session open with the microphone off.
Hide Dictate while Live connects, reconnects or speaks. Restore it for the
next written question when the teacher finishes and voice input is off.
During microphone setup the screen reader reports preparation. Recording
starts only after permission and audio setup succeed. Stop and Send move
focus to the discard button during transcription.

## Integration and recovery

- Keep the draft in `AskBlock.tsx`. Preserve images and snapshot the cursor,
  current text and lesson location before showing the recording bar. Insert
  the transcript at the cursor and preserve the rest of the draft.
  A typed “Why does” followed by a dictated “ice float?” should produce one
  question, “Why does ice float?”.
- Pass the combined text directly to the existing submission handler when the
  learner chose Send. Reading React state immediately after updating the draft
  can submit the previous text. Keep the existing typed submission rules,
  including the Live length limit and [keyboard shortcuts](learner-follow-up-input-shortcuts.md).
  The lesson's existing answer mode still applies.
- Share the recording bar above the two input variants in `AskBlock`.
  Reuse the question controls in `LiveVoiceFollowUpInput` and the explicit
  permission and cancellation logic in `LiveVoiceFollowUpAudio.requestMicrophone`.
  The Live meter includes teacher playback, so sample the microphone directly
  for dictation. Use accessible button names from shared translations,
  keyboard activation and a reduced-motion indication.
- Release the device when recording ends. Cancel pending permission or capture
  on dismissal, lost ownership or navigation. Ignore late responses for an
  old draft. Permission denial, silence, network failures and rejected sends
  must leave the learner able to continue typing. Never submit an empty result,
  send the old text alone after transcription fails, or retry a send automatically.

## Transcription and deployment

Set `FOLLOW_UP_DICTATION_ENABLED=true` and supply `OPENAI_API_KEY` on
the API server to enable dictation. The default is off. The browser receives
only the capability flag. Voice Chat settings are independent.

The browser sends one completed recording to
`POST /api/learn/shifu/<shifu_bid>/follow-up/<outline_bid>/transcription`.
The [route](../../src/api/flaskr/service/learn/live_follow_up_routes.py)
checks the authenticated learner, origin, lesson access, preview permission,
current progress, anchor and follow-up setting. It marks the body sensitive
and returns an uncached transcript. Only a submitted question enters history.

The [transcription service](../../src/api/flaskr/service/learn/follow_up_dictation.py)
accepts 0.25 to 120 seconds of mono PCM16 at 16 kHz. It builds the WAV header
on the server so the sample count determines duration. It uses the existing
provider resolver and LiteLLM to send one WAV file to OpenAI's
[file transcription API](https://developers.openai.com/api/docs/guides/speech-to-text)
using `gpt-transcribe`. The provider timeout is 30 seconds with automatic
retries disabled. Keep audio and transcripts out of analytics and request logs.

### Paid request limits

AI Shifu allows 30 attempts per learner and 600 across the site in each fixed
UTC hour. Each accepted Stop or Send upload reserves one attempt before the
provider call. At two minutes the browser automatically takes the Stop path
and returns editable text. Sending that draft later requires no second upload.
Discarding before upload costs no attempt. Cancellation after admission and
provider failures still count. Error code `4024` indicates that either hourly
limit was reached. The learner can type immediately or retry next hour.
These counters apply independently of OpenAI's account limits and billing.

Use shared Redis to enforce the limits across workers. A configured Redis
failure blocks transcription. When Redis is disabled, the in-memory counters
are local to each process and reset on restart.

## Reference and acceptance checks

The [Codex dictation example](https://learn.chatgpt.com/docs/prompting#use-voice-dictation)
shows a waveform, timer, square and arrow. AI Shifu omits the timer. The
[Voice guide](https://learn.chatgpt.com/docs/features/voice#chatgpt-voice-and-voice-dictation)
distinguishes a spoken conversation from prompt entry. The Stop and Send
behaviors above specify AI Shifu's design.

Test X followed by another recording, a long pause, Stop followed by editing, Send while
recording, a double tap, a late response after changing lessons, a failed
transcription with existing text and an image, and switching between dictation
and a muted or active call. Exercise desktop and mobile layouts in reading and
listening modes. Check that typing remains usable without microphone access.

## Product analytics

Product analysts compare usable transcripts per accepted attempt between
ordinary and Live-enabled inputs to decide where recording needs improvement.
Emit `learner_follow_up_dictation_attempt` once on intentional activation
before permission, then `learner_follow_up_dictation_result` once per attempt
when text is delivered, an error occurs or the attempt is cancelled. Include
eligible learners and guest sessions, exclude teacher previews, hidden or
disabled controls, repeated clicks and Voice Chat. Both events carry only
`mode` (`text` or `live_voice`). Results add `action` (`none`, `stop` or
`send`) and `outcome` (`success`, `failed` or `cancelled`). Success means
usable text, independent of whether its subsequent submission succeeds.
No backfill. Existing submission and Live events retain their meanings.
Tracking failures cannot affect capture or delivery. Never track audio,
levels, text, identifiers or raw errors in these events.
