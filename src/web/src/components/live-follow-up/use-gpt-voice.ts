'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { useTracking } from '@/hooks/use-tracking';
import useExclusiveAudio from '@/hooks/use-exclusive-audio';
import {
  endLiveFollowUpSession,
  LiveFollowUpControlError,
  type GptLiveSession,
  type LiveFollowUpTurnAcknowledgement,
} from '@/lib/live-voice-follow-up';
import { LiveFollowUpOwnership } from './live-follow-up-ownership';
import {
  LiveFollowUpTurnWriter,
  type LiveTurnCommit,
} from './live-follow-up-turn-writer';
import { LiveFollowUpSessionAdmission } from './live-follow-up-session-admission';
import { useLiveFollowUpReadiness } from './use-live-follow-up-readiness';
import {
  initialState,
  LIVE_QUESTION_LIMIT,
  type LiveVoiceFollowUpController,
  type LiveVoiceFollowUpViewState,
  type StartTarget,
  type UseLiveVoiceFollowUpOptions,
} from './live-voice-controller';
import * as analytics from './live-voice-follow-up-analytics';
import { GptPeer } from './gpt-peer';
import { GptTranscript, type GptTranscriptMessage } from './gpt-transcript';
import { buildGptUpdate } from './gpt-typed-question';

type ErrorCode = analytics.LiveVoiceFollowUpErrorCode;
type EndReason = analytics.LiveVoiceFollowUpEndReason;
type Question = { text: string; method: 'button' | 'keyboard'; id: string };

function failureCode(error: unknown): ErrorCode {
  if (error instanceof LiveFollowUpControlError) {
    if (
      error.reason === 'capacity_exceeded' ||
      error.reason === 'restart_limit'
    )
      return error.reason;
    if (error.reason === 'pending' || error.reason === 'response_lost')
      return 'network_error';
    return error.reason === 'admission_unavailable'
      ? 'server_error'
      : 'session_create_failed';
  }
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return 'microphone_denied';
    if (error.name === 'NotFoundError') return 'microphone_unavailable';
    if (error.name === 'NotReadableError') return 'microphone_busy';
  }
  return 'network_error';
}

type Attempt = {
  target: StartTarget;
  peer?: GptPeer;
  ownership?: LiveFollowUpOwnership;
  writer?: LiveFollowUpTurnWriter;
  session?: GptLiveSession;
  transcript: GptTranscript;
  publishFinished: () => void;
  ready: Promise<boolean>;
  settle: (connected: boolean) => void;
  connected: boolean;
  readyAt?: number;
  reason?: 'user_start' | 'takeover';
  deadline: number;
  authorizedUntil?: number;
  handoverGuard?: ReturnType<typeof setTimeout>;
  cancelled?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  paused: boolean;
  pending: boolean;
  sending: boolean;
  hadExchange: boolean;
  deferred?: LiveTurnCommit[];
  candidate?: Attempt;
  waiting?: { id: string; timer: ReturnType<typeof setTimeout> };
  track: (event: string, data: Record<string, unknown>) => void;
  base: Pick<
    UseLiveVoiceFollowUpOptions,
    'shifuBid' | 'outlineBid' | 'learningMode'
  > &
    Pick<StartTarget, 'surface'>;
};

function reportAttempt(a: Attempt, reason: 'user_start' | 'takeover') {
  if (a.reason) return;
  a.reason = reason;
  a.track(
    analytics.LIVE_VOICE_FOLLOW_UP_ATTEMPT_EVENT,
    analytics.buildLiveVoiceFollowUpAttemptAnalytics(a.base, reason),
  );
}

function result(
  a: Attempt,
  outcome: analytics.LiveVoiceFollowUpOutcome,
  errorCode: ErrorCode,
) {
  reportAttempt(a, 'user_start');
  a.track(
    analytics.LIVE_VOICE_FOLLOW_UP_RESULT_EVENT,
    analytics.buildLiveVoiceFollowUpResultAnalytics({
      ...a.base,
      outcome,
      errorCode,
      connectionReason: a.reason!,
    }),
  );
  if (a.pending) microphoneResult(a, outcome, errorCode);
}

function microphoneResult(
  a: Attempt,
  outcome: analytics.LiveVoiceFollowUpOutcome,
  errorCode: ErrorCode,
) {
  a.track(
    analytics.LIVE_VOICE_FOLLOW_UP_MICROPHONE_RESULT_EVENT,
    analytics.buildLiveVoiceFollowUpMicrophoneAnalytics({
      ...a.base,
      outcome,
      errorCode,
      enabled: true,
    }),
  );
}

function outcomeEvent(a: Attempt, name: string, outcome: string) {
  a.track(name, {
    ...analytics.buildLiveVoiceFollowUpAttemptAnalytics(a.base),
    outcome,
  });
}

function settleReply(
  a: Attempt,
  outcome: 'cancelled' | 'rejected' | 'audible' | 'timeout',
  id = a.waiting?.id,
) {
  if (!a.waiting || a.waiting.id !== id) return false;
  clearTimeout(a.waiting.timer);
  a.waiting = undefined;
  outcomeEvent(a, analytics.LIVE_TEXT_REPLY, outcome);
  return true;
}

function enqueue(a: Attempt, turns: LiveTurnCommit[]) {
  if (turns.length) a.writer?.enqueue(turns);
}

export function useGptVoice(
  options: UseLiveVoiceFollowUpOptions,
): LiveVoiceFollowUpController {
  const { shifuBid, outlineBid, sessionScope, learningMode, previewMode } =
    options;
  const scope = JSON.stringify([
    shifuBid,
    outlineBid,
    sessionScope,
    previewMode,
  ]);
  const { trackEvent } = useTracking();
  const { requestExclusive, releaseExclusive } = useExclusiveAudio();
  const [view, setView] = useState<LiveVoiceFollowUpViewState>(initialState);
  const live = useRef<Attempt | null>(null);
  const closing = useRef(new Map<LiveFollowUpTurnWriter, string>());
  const drainPrevious = useRef<(() => Promise<void>) | null>(null);
  const admission = useRef(new LiveFollowUpSessionAdmission());
  const { prepare, readiness } = useLiveFollowUpReadiness(
    scope,
    'openai',
    view.state !== 'ended',
  );

  const retire = useCallback((a: Attempt, end: string, unload = false) => {
    clearTimeout(a.timer);
    clearTimeout(a.handoverGuard);
    a.settle(false);
    settleReply(a, 'cancelled');
    a.ownership?.stop();
    a.peer?.close();
    if (a.session) a.publishFinished();
    const writer = a.writer;
    if (!writer) return;
    const save = unload ? writer.handOffForUnload([], end) : writer.finish(end);
    if (!unload) {
      const pending = closing.current;
      pending.set(writer, end);
      const done = () => pending.delete(writer);
      void save.then(done, done);
    }
    const drain = () => writer.retryFinish(end);
    drainPrevious.current = drain;
    void save.catch(() => {
      if (!live.current && drainPrevious.current === drain)
        setView(v => ({ ...v, errorCode: 'server_error' }));
    });
  }, []);

  const finish = useCallback(
    (reason: EndReason, error?: ErrorCode, unload = false) => {
      const a = live.current;
      if (!a) return;
      live.current = null;
      a.cancelled =
        reason === 'user_end' ||
        reason === 'user_close' ||
        reason === 'lesson_changed';
      if (a.candidate) {
        a.candidate.cancelled = a.cancelled;
        a.candidate.peer?.close({ flush: false });
        a.candidate.settle(false);
        clearTimeout(a.candidate.timer);
      }
      if (a.deferred) {
        const turns = a.deferred;
        a.deferred = undefined;
        enqueue(a, turns);
      }
      if (performance.now() >= a.deadline) {
        reason = 'timeout';
        error = 'session_expired';
      }
      retire(
        a,
        reason === 'user_end' || reason === 'user_close'
          ? 'ended_by_user'
          : reason,
        unload,
      );
      releaseExclusive();
      if (a.readyAt === undefined)
        result(a, error ? 'failed' : 'cancelled', error ?? 'none');
      else {
        if (a.pending)
          microphoneResult(a, error ? 'failed' : 'cancelled', error ?? 'none');
        a.track(
          analytics.LIVE_VOICE_FOLLOW_UP_SESSION_END_EVENT,
          analytics.buildLiveVoiceFollowUpSessionEndAnalytics({
            ...a.base,
            durationMs: performance.now() - a.readyAt,
            hadExchange: a.hadExchange || a.transcript.exchanged,
            endReason: reason,
          }),
        );
      }
      setView({
        ...initialState,
        anchorElementBid: a.target.anchorElementBid,
        endReason: reason,
        errorCode: error ?? null,
      });
    },
    [releaseExclusive, retire],
  );

  const fail = useCallback(
    (a: Attempt, error?: unknown) => {
      if (live.current === a) finish('connection_error', failureCode(error));
    },
    [finish],
  );

  const pause = useCallback(
    (reason: analytics.LiveVoiceFollowUpPauseReason = 'panel_closed') => {
      const a = live.current;
      if (!a) return;
      if (a.pending || !a.connected || a.candidate) return finish('user_close');
      if (a.paused) return;
      a.paused = true;
      settleReply(a, 'cancelled');
      a.peer?.pause();
      a.ownership?.pause();
      releaseExclusive();
      setView(v => ({
        ...v,
        paused: true,
        microphoneMode: 'off',
        inputActive: false,
      }));
      a.track(
        analytics.LIVE_VOICE_FOLLOW_UP_PAUSE_EVENT,
        analytics.buildLiveVoiceFollowUpPauseAnalytics({ ...a.base, reason }),
      );
    },
    [finish, releaseExclusive],
  );

  const submitted = useCallback(
    (a: Attempt, q: Question, interrupted: boolean) => {
      settleReply(a, 'cancelled');
      a.track(
        analytics.LIVE_VOICE_FOLLOW_UP_TEXT_SUBMIT_EVENT,
        analytics.buildLiveVoiceFollowUpTextAnalytics({
          ...a.base,
          submissionMethod: q.method,
          interrupted,
        }),
      );
      a.waiting = {
        id: q.id,
        timer: setTimeout(() => {
          if (live.current === a && settleReply(a, 'timeout', q.id))
            setView(v => ({ ...v, errorCode: 'reply_timeout' }));
        }, 20_000),
      };
    },
    [],
  );

  // A connection owns its transcript, clock, callbacks and ordered outbox.
  // Keep the predecessor active until the server admits its replacement.
  const connect = useCallback(
    (target: StartTarget, question?: Question, prior?: Attempt) => {
      const { anchorElementBid } = target;
      const identity = () => ({
        outlineBid,
        anchorElementBid,
        sessionBid: a.session!.session_bid,
      });
      const history = (
        turn: LiveTurnCommit,
        ack?: LiveFollowUpTurnAcknowledgement,
      ) => ({
        ...identity(),
        turnIndex: turn.turnIndex,
        messageId: turn.messageId,
        userTranscript: turn.userTranscript,
        assistantTranscript: turn.playedAnswerTranscript,
        interrupted: turn.interrupted,
        askElementBid: ack?.ask_element_bid,
        answerElementBid: ack?.answer_element_bid || undefined,
        replies: turn.replies?.map(reply => ({
          ...reply,
          elementBid: ack?.replies?.find(
            item => item.message_id === reply.messageId,
          )?.element_bid,
        })),
      });
      // Allow early playback while server registration is in flight. Until
      // registration succeeds the draft still belongs to the composer.
      let provisional = question
        ? new Map<string, GptTranscriptMessage>()
        : undefined;
      let earlyReply = false;
      const show = (message: GptTranscriptMessage) => {
        if (a.session) options.onTranscript?.({ ...identity(), ...message });
      };
      const transcript = new GptTranscript(
        message => {
          if (provisional) provisional.set(message.messageId, message);
          else show(message);
        },
        turn => {
          if (provisional || !a.writer) return;
          options.onTurnFinalized?.(history(turn));
          try {
            if (a.deferred) a.deferred.push(turn);
            else enqueue(a, [turn]);
          } catch (error) {
            fail(a, error);
          }
        },
      );
      let settle!: (ready: boolean) => void;
      const ready = new Promise<boolean>(resolve => {
        settle = resolve;
      });
      const a: Attempt = {
        target,
        transcript,
        ready,
        settle,
        connected: false,
        hadExchange: false,
        publishFinished: () => options.onSessionFinished?.(identity()),
        base: { shifuBid, outlineBid, learningMode, surface: target.surface },
        deadline: Infinity,
        paused: false,
        pending: !question,
        sending: !!question,
        readyAt: prior?.readyAt,
        reason: prior?.reason,
        track: (event, data) => {
          if (
            previewMode ||
            target.surface === 'teacher_preview' ||
            sessionScope === 'classroom'
          )
            return;
          try {
            void Promise.resolve(
              trackEvent(event, { ...data, live_provider: 'openai' }),
            ).catch(() => {});
          } catch {
            /* Tracking is best effort. */
          }
        },
      };
      if (prior) prior.candidate = a;
      else {
        live.current = a;
        setView({
          ...initialState,
          open: true,
          state: 'connecting',
          anchorElementBid,
          microphonePending: !question,
          textPending: !!question,
        });
        requestExclusive(() => pause('audio_replaced'));
      }
      const current = () =>
        !notified &&
        !document.hidden &&
        (live.current === a ||
          (!!prior && live.current === prior && prior.candidate === a));
      let interrupted = false;
      let muted = false;
      let notified = false;
      const failure = (error?: unknown) => {
        if (!current()) return;
        if (prior && live.current === prior) {
          if (notified) return;
          notified = true;
          clearTimeout(a.timer);
          a.peer?.close({ flush: false });
          // Revalidate the old revision before accepting more input. A lost
          // create response can mean the server already transferred ownership.
          void (async () => {
            try {
              // A transport failure can hide a transfer that already succeeded.
              if (
                !(error instanceof LiveFollowUpControlError) ||
                error.reason === 'response_lost' ||
                error.reason === 'pending'
              )
                prior.peer!.holdForValidation();
              await prior.ownership!.resume();
              if (live.current !== prior || prior.candidate !== a) return;
              clearTimeout(prior.handoverGuard);
              prior.peer!.activate(!prior.peer!.muted);
              prior.candidate = undefined;
              const turns = prior.deferred ?? [];
              prior.deferred = undefined;
              enqueue(prior, turns);
              setView(v => ({ ...v, errorCode: failureCode(error) }));
            } catch (lost) {
              fail(prior, lost);
            } finally {
              a.settle(false);
            }
          })();
        } else fail(a, error);
      };
      const connected = async () => {
        if (!current() || live.current !== a || a.connected || !a.session)
          return;
        if (performance.now() >= a.deadline) return finish('timeout');
        const peer = a.peer!;
        try {
          if (question) {
            peer.registerTyped(question.id, question.text);
            peer.activate(false);
            if (a.session.registration_status === 'pending') {
              await admission.current.register(a.session);
              if (!current()) return;
            }
            provisional?.forEach(show);
            provisional = undefined;
            submitted(a, question, interrupted);
            if (earlyReply) settleReply(a, 'audible', question.id);
          }
          a.connected = true;
          peer.activate(!muted);
          clearTimeout(a.timer);
          a.timer = setTimeout(
            () => {
              if (live.current === a) finish('timeout', 'session_expired');
            },
            Math.max(0, a.deadline - performance.now()),
          );
          if (!prior) {
            a.readyAt = performance.now();
            result(a, 'success', 'none');
          }
          a.pending = false;
          if (question) a.sending = false;
          setView(v => ({
            ...v,
            state: 'listening',
            inputActive: peer.hasMicrophone && !muted,
            microphoneMode: peer.hasMicrophone
              ? muted
                ? 'muted'
                : 'live'
              : 'off',
            microphonePending: false,
            textPending: false,
          }));
          a.settle(true);
        } catch (error) {
          failure(error);
        }
      };
      const delivery = (id: string, outcome: 'accepted' | 'rejected') => {
        if (live.current !== a || a.paused) return;
        outcomeEvent(a, analytics.LIVE_TEXT_DELIVERY, outcome);
        if (outcome === 'rejected' && settleReply(a, 'rejected', id))
          setView(v => ({ ...v, errorCode: 'text_failed' }));
      };
      const setup = async () => {
        try {
          const peer = new GptPeer(
            transcript,
            () => void connected(),
            failure,
            {
              onAudibleReply: id => {
                if (live.current !== a) return;
                if (provisional && id === question?.id) earlyReply = true;
                else settleReply(a, 'audible', id);
              },
              onSpokenQuestion: () => {
                if (live.current === a) settleReply(a, 'cancelled');
              },
              onMicrophoneEnded: () => {
                if (live.current === a)
                  setView(v => ({
                    ...v,
                    microphoneMode: 'off',
                    inputActive: false,
                    microphoneError: 'microphone_unavailable',
                  }));
              },
              onTypedReceipt: id => delivery(id, 'accepted'),
              onTypedError: id => delivery(id, 'rejected'),
            },
          );
          a.peer = peer;
          if (prior) await peer.copyMicrophone(prior.peer!);
          else if (!question) await peer.capture();
          if (!current()) return;
          const setupDeadline = performance.now() + 20_000;
          a.timer = setTimeout(failure, 20_000);
          const offer = await peer.offer();
          if (!current()) return;
          if (prior) {
            await prior.writer!.drain();
            if (!current()) return;
            // Keep the old call intact on refusal. Buffer new saves until
            // the server has read this visible tail alongside durable history.
            prior.deferred = [];
            // Admission temporarily moves the server owner to a pending
            // revision. Ignore outstanding polls for the old revision.
            prior.ownership!.pause();
            prior.handoverGuard = setTimeout(
              () => {
                if (live.current === prior && prior.candidate === a)
                  prior.peer!.holdForValidation();
              },
              Math.max(0, (prior.authorizedUntil ?? 0) - performance.now()),
            );
          } else await drainPrevious.current?.();
          if (!current()) return;
          const session = await admission.current.create(
            shifuBid,
            outlineBid,
            {
              anchor_element_bid: anchorElementBid,
              preview_mode: previewMode,
              learning_mode: learningMode,
              surface: target.surface,
              webrtc_offer: offer,
              ...(question && { initial_question: question.text }),
              ...(prior && {
                operation: 'replace',
                replace_session_bid: prior.session!.session_bid,
                expected_admission_revision: prior.session!.admission_revision,
                visible_messages: prior.transcript.visibleMessages().slice(-20),
              }),
            },
            current,
            prior ? undefined : reason => reportAttempt(a, reason),
          );
          if (!current()) {
            await endLiveFollowUpSession(session.session_bid, 'ended_by_user');
            return;
          }
          if (prior) {
            interrupted = prior.peer!.audibleNow;
            muted = prior.peer!.muted;
            prior.candidate = undefined;
            live.current = a;
            const buffered = prior.deferred ?? [];
            prior.deferred = undefined;
            enqueue(prior, buffered);
            retire(prior, 'replaced');
            a.hadExchange = prior.hadExchange || prior.transcript.exchanged;
          }
          a.session = session;
          a.writer = new LiveFollowUpTurnWriter(
            session.session_bid,
            (turn, ack) => options.onTurnCommitted?.(history(turn, ack)),
            failure,
          );
          const remaining = session.expires_in_ms;
          if (
            typeof remaining !== 'number' ||
            !Number.isFinite(remaining) ||
            !session.admission_revision
          )
            return failure();
          a.deadline = performance.now() + Math.min(remaining, 900_000);
          if (remaining <= 0) return finish('timeout');
          if (a.deadline < setupDeadline) {
            clearTimeout(a.timer);
            a.timer = setTimeout(() => {
              if (live.current === a) finish('timeout', 'session_expired');
            }, remaining);
          }
          let validated = false;
          a.ownership = new LiveFollowUpOwnership(
            session.session_bid,
            session.admission_revision,
            deadline => {
              a.authorizedUntil = deadline;
              validated = true;
            },
            failure,
          );
          await a.ownership.start(session.previous_admission_revision);
          if (!current()) return;
          if (!validated) return failure();
          if (performance.now() >= a.deadline) return finish('timeout');
          // Preserve the order of the two session outboxes even when the
          // predecessor's last acknowledgement is delayed.
          if (prior) await drainPrevious.current?.();
          if (current()) await peer.answer(session.webrtc_answer);
        } catch (error) {
          failure(error);
        }
      };
      void setup();
      return a;
    },
    [
      outlineBid,
      shifuBid,
      learningMode,
      options,
      fail,
      previewMode,
      sessionScope,
      trackEvent,
      requestExclusive,
      pause,
      finish,
      submitted,
      retire,
    ],
  );

  const resume = useCallback(
    async (a: Attempt, microphone: boolean) => {
      const paused = a.paused;
      a.pending = microphone;
      setView(v => ({
        ...v,
        microphonePending: microphone,
        microphoneError: null,
        errorCode: null,
      }));
      try {
        if (paused) {
          requestExclusive(() => pause('audio_replaced'));
          await a.ownership!.resume();
          if (live.current !== a) return false;
        }
        if (microphone) await a.peer!.capture();
        if (live.current !== a) return false;
        if (document.hidden || performance.now() >= a.deadline) {
          finish('user_close');
          return false;
        }
        a.paused = false;
        a.pending = false;
        a.peer!.activate(microphone);
        if (microphone) microphoneResult(a, 'success', 'none');
        setView(v => ({
          ...v,
          paused: false,
          microphoneMode: microphone ? 'live' : 'off',
          inputActive: microphone,
          microphonePending: false,
        }));
        if (paused)
          a.track(
            analytics.LIVE_VOICE_FOLLOW_UP_RESUME_EVENT,
            analytics.buildLiveVoiceFollowUpResumeAnalytics(a.base),
          );
        return true;
      } catch (error) {
        if (paused) fail(a, error);
        else if (live.current === a) {
          a.pending = false;
          microphoneResult(a, 'failed', failureCode(error));
          setView(v => ({
            ...v,
            microphonePending: false,
            microphoneError: failureCode(error),
          }));
        }
        return false;
      }
    },
    [requestExclusive, pause, finish, fail],
  );

  const eligible = !!outlineBid && sessionScope !== 'classroom';
  const start = useCallback(
    (target: StartTarget) => {
      if (!eligible || document.hidden) return;
      const previous = live.current;
      if (!previous) {
        if (readiness === 'ready') connect(target);
        return;
      }
      if (
        !previous.pending &&
        !previous.sending &&
        previous.connected &&
        previous.target.anchorElementBid === target.anchorElementBid &&
        (previous.paused || !previous.peer?.hasMicrophone)
      )
        void resume(previous, true);
    },
    [eligible, readiness, connect, resume],
  );

  const sendText = useCallback(
    async (target: StartTarget, input: string, method: Question['method']) => {
      const text = input.trim();
      if (
        !eligible ||
        document.hidden ||
        !text ||
        text.length > LIVE_QUESTION_LIMIT
      )
        return false;
      const q: Question = { text, method, id: crypto.randomUUID() };
      const a = live.current;
      if (!a) return readiness === 'ready' && connect(target, q).ready;
      if (a.sending || a.target.anchorElementBid !== target.anchorElementBid)
        return false;
      a.sending = true;
      setView(v => ({ ...v, textPending: true, errorCode: null }));
      try {
        if (!(await a.ready) || live.current !== a) return false;
        if (a.paused && !(await resume(a, false))) return false;
        const wire = await buildGptUpdate(q.id, text);
        if (live.current !== a || a.paused || document.hidden) return false;
        if (wire === null) {
          a.track(
            analytics.LIVE_RESTART_ATTEMPT,
            analytics.buildLiveVoiceFollowUpAttemptAnalytics(a.base),
          );
          const replacement = connect(target, q, a);
          const sent = await replacement.ready;
          outcomeEvent(
            a,
            analytics.LIVE_RESTART_RESULT,
            sent
              ? 'success'
              : live.current === a
                ? 'refused'
                : replacement.cancelled
                  ? 'cancelled'
                  : 'failed',
          );
          return sent;
        }
        const interrupted = a.peer!.sendTyped(wire, q.id, text);
        submitted(a, q, interrupted);
        return true;
      } catch {
        if (live.current === a)
          setView(v => ({ ...v, errorCode: 'text_failed' }));
        return false;
      } finally {
        a.sending = false;
        if (live.current === a) setView(v => ({ ...v, textPending: false }));
      }
    },
    [eligible, readiness, connect, resume, submitted],
  );
  useEffect(() => {
    const hide = () => {
      if (document.hidden) pause('page_hidden');
      else if (live.current && performance.now() >= live.current.deadline)
        finish('timeout');
    };
    const leave = () => {
      for (const [writer, reason] of closing.current)
        void writer.handOffForUnload([], reason).catch(() => {});
      finish('lesson_changed', undefined, true);
    };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
      finish('lesson_changed');
    };
  }, [scope, pause, finish]);

  const close = useCallback(() => finish('user_close'), [finish]);
  const readVoiceLevel = useCallback(
    () => live.current?.peer?.readLevel ?? 0,
    [],
  );
  const toggleMuted = useCallback(() => {
    const a = live.current;
    if (!a || a.pending || a.paused) return;
    const muted = a.peer?.toggle();
    if (muted === undefined) return;
    setView(v => ({
      ...v,
      microphoneMode: muted ? 'muted' : 'live',
      inputActive: !muted,
    }));
    a.track(
      analytics.LIVE_VOICE_FOLLOW_UP_MUTE_CHANGE_EVENT,
      analytics.buildLiveVoiceFollowUpMuteAnalytics(a.base, muted),
    );
  }, []);
  return {
    ...view,
    liveProvider: 'openai',
    prepare,
    readiness,
    readVoiceLevel,
    close,
    pause,
    start,
    startMicrophone: start,
    toggleMuted,
    end: () => finish('user_end'),
    retry: () => {},
    stopMicrophone: () => pause('microphone_off'),
    sendText,
  };
}
