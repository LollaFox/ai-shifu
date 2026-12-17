'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { useTracking } from '@/hooks/use-tracking';
import useExclusiveAudio from '@/hooks/use-exclusive-audio';
import {
  endLiveFollowUpSession,
  LiveFollowUpControlError,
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
  type LiveVoiceFollowUpController,
  type LiveVoiceFollowUpViewState,
  type StartTarget,
  type UseLiveVoiceFollowUpOptions,
} from './live-voice-controller';
import * as analytics from './live-voice-follow-up-analytics';
import { GptPeer } from './gpt-peer';
import { GptTranscript } from './gpt-transcript';

type ErrorCode = analytics.LiveVoiceFollowUpErrorCode;
type EndReason = analytics.LiveVoiceFollowUpEndReason;

function failureCode(error: unknown): ErrorCode {
  if (error instanceof LiveFollowUpControlError) {
    if (error.reason === 'capacity_exceeded') return 'capacity_exceeded';
    return 'session_create_failed';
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
  readyAt?: number;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
  paused: boolean;
  pending: boolean;
  sessionBid?: string;
  transcript: GptTranscript;
  track: (event: string, data: Record<string, unknown>) => void;
  base: Pick<
    UseLiveVoiceFollowUpOptions,
    'shifuBid' | 'outlineBid' | 'learningMode'
  > &
    Pick<StartTarget, 'surface'>;
};

const result = (
  attempt: Attempt,
  outcome: analytics.LiveVoiceFollowUpOutcome,
  errorCode: ErrorCode,
) => {
  const fields = { ...attempt.base, outcome, errorCode };
  attempt.track(
    analytics.LIVE_VOICE_FOLLOW_UP_RESULT_EVENT,
    analytics.buildLiveVoiceFollowUpResultAnalytics({
      ...fields,
      connectionReason: 'user_start',
    }),
  );
  attempt.track(
    analytics.LIVE_VOICE_FOLLOW_UP_MICROPHONE_RESULT_EVENT,
    analytics.buildLiveVoiceFollowUpMicrophoneAnalytics({
      ...fields,
      enabled: true,
    }),
  );
};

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
  const drainPrevious = useRef<(() => Promise<void>) | null>(null);
  const admission = useRef(new LiveFollowUpSessionAdmission());
  const { prepare, readiness } = useLiveFollowUpReadiness(
    scope,
    'openai',
    view.state !== 'ended',
  );

  const finish = useCallback(
    (reason: EndReason, error?: ErrorCode, unload = false) => {
      const a = live.current;
      if (!a) return;
      live.current = null;
      clearTimeout(a.timer);
      a.ownership?.stop();
      a.peer?.close();
      releaseExclusive();
      const expired = performance.now() >= a.deadline;
      if (expired) {
        reason = 'timeout';
        error = 'session_expired';
      }
      if (a.readyAt === undefined)
        result(a, error ? 'failed' : 'cancelled', error ?? 'none');
      else
        a.track(
          analytics.LIVE_VOICE_FOLLOW_UP_SESSION_END_EVENT,
          analytics.buildLiveVoiceFollowUpSessionEndAnalytics({
            ...a.base,
            durationMs: performance.now() - a.readyAt,
            hadExchange: a.transcript.exchanged,
            endReason: reason,
          }),
        );
      if (a.writer) {
        const end =
          reason === 'user_end' || reason === 'user_close'
            ? 'ended_by_user'
            : reason;
        const save = unload
          ? a.writer.handOffForUnload([], end)
          : a.writer.finish(end);
        const writer = a.writer;
        const drain = () => writer.retryFinish(end);
        drainPrevious.current = drain;
        void save.catch(() => {
          if (!live.current && drainPrevious.current === drain)
            setView(v => ({ ...v, errorCode: 'server_error' }));
        });
      }
      setView({
        ...initialState,
        anchorElementBid: a.target.anchorElementBid,
        endReason: reason,
        errorCode: error ?? null,
      });
    },
    [releaseExclusive],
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
      if (a.pending || a.readyAt === undefined) {
        finish('user_close');
        return;
      }
      if (a.paused) return;
      a.paused = true;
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

  const start = useCallback(
    async (target: StartTarget) => {
      if (document.hidden || !outlineBid || sessionScope === 'classroom')
        return;
      const previous = live.current;
      if (previous) {
        if (
          !previous.paused ||
          previous.pending ||
          previous.target.anchorElementBid !== target.anchorElementBid
        )
          return;
        if (performance.now() >= previous.deadline) return finish('timeout');
        previous.pending = true;
        setView(v => ({ ...v, microphonePending: true }));
        try {
          requestExclusive(() => pause('audio_replaced'));
          await previous.ownership!.resume();
          if (live.current !== previous) return;
          await previous.peer!.capture();
          if (live.current !== previous) return;
          if (document.hidden || performance.now() >= previous.deadline)
            return finish('user_close');
          previous.paused = false;
          previous.pending = false;
          previous.peer!.activate();
          setView(v => ({
            ...v,
            paused: false,
            microphoneMode: 'live',
            inputActive: true,
            microphonePending: false,
          }));
          previous.track(
            analytics.LIVE_VOICE_FOLLOW_UP_RESUME_EVENT,
            analytics.buildLiveVoiceFollowUpResumeAnalytics(previous.base),
          );
        } catch (error) {
          fail(previous, error);
        }
        return;
      }
      if (readiness !== 'ready') return;
      const anchorElementBid = target.anchorElementBid;
      const identity = () => ({
        outlineBid,
        anchorElementBid,
        sessionBid: a.sessionBid!,
      });
      const history = (turn: LiveTurnCommit) => ({
        ...identity(),
        turnIndex: turn.turnIndex,
        userTranscript: turn.userTranscript,
        assistantTranscript: turn.playedAnswerTranscript,
        interrupted: turn.interrupted,
      });
      const transcript = new GptTranscript(
        turn => {
          if (!a.sessionBid) return;
          const common = {
            ...identity(),
            turnIndex: turn.turnIndex,
            final: false,
          };
          options.onTranscript?.({
            ...common,
            role: 'user',
            text: turn.userTranscript,
          });
          if (turn.playedAnswerTranscript)
            options.onTranscript?.({
              ...common,
              role: 'assistant',
              text: turn.playedAnswerTranscript,
            });
        },
        turn => {
          if (!a.writer) return;
          options.onTurnFinalized?.(history(turn));
          try {
            a.writer.enqueue([turn]);
          } catch {
            fail(a);
          }
        },
      );
      const a: Attempt = {
        target,
        transcript,
        base: { shifuBid, outlineBid, learningMode, surface: target.surface },
        deadline: Infinity,
        paused: false,
        pending: true,
        track: (event, data) => {
          if (previewMode || target.surface === 'teacher_preview') return;
          try {
            void Promise.resolve(
              trackEvent(event, { ...data, live_provider: 'openai' }),
            ).catch(() => {});
          } catch {
            /* Best effort. */
          }
        },
      };
      live.current = a;
      const current = () => live.current === a && !document.hidden;
      const failure = (error?: unknown) => fail(a, error);
      const connected = () => {
        if (!current() || a.readyAt !== undefined) return;
        if (performance.now() >= a.deadline) return finish('timeout');
        clearTimeout(a.timer);
        a.timer = setTimeout(() => {
          if (live.current === a) finish('timeout', 'session_expired');
        }, a.deadline - performance.now());
        a.readyAt = performance.now();
        a.pending = false;
        a.peer!.activate();
        setView(v => ({
          ...v,
          state: 'listening',
          inputActive: true,
          microphoneMode: 'live',
          microphonePending: false,
        }));
        result(a, 'success', 'none');
      };
      setView({
        ...initialState,
        open: true,
        state: 'connecting',
        anchorElementBid,
        microphonePending: true,
      });
      a.track(
        analytics.LIVE_VOICE_FOLLOW_UP_ATTEMPT_EVENT,
        analytics.buildLiveVoiceFollowUpAttemptAnalytics(a.base, 'user_start'),
      );
      requestExclusive(() => pause('audio_replaced'));
      try {
        const peer = new GptPeer(transcript, connected, failure);
        a.peer = peer;
        await peer.capture();
        if (!current()) return;
        const setupDeadline = performance.now() + 20_000;
        a.timer = setTimeout(failure, 20_000);
        const offer = await peer.offer();
        // No new history snapshot can race this page's previous commit.
        await drainPrevious.current?.();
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
          },
          current,
        );
        if (!current()) {
          await endLiveFollowUpSession(session.session_bid, 'ended_by_user');
          return;
        }
        a.sessionBid = session.session_bid;
        a.writer = new LiveFollowUpTurnWriter(
          a.sessionBid,
          (turn, ack) =>
            options.onTurnCommitted?.({
              ...history(turn),
              askElementBid: ack?.ask_element_bid,
              answerElementBid: ack?.answer_element_bid,
            }),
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
        a.ownership = new LiveFollowUpOwnership(
          a.sessionBid,
          session.admission_revision,
          () => {},
          failure,
        );
        await a.ownership.start(session.previous_admission_revision);
        if (!current()) return;
        await peer.answer(session.webrtc_answer);
      } catch (error) {
        failure(error);
      }
    },
    [
      shifuBid,
      outlineBid,
      sessionScope,
      learningMode,
      previewMode,
      options,
      readiness,
      trackEvent,
      finish,
      fail,
      requestExclusive,
      pause,
    ],
  );

  useEffect(() => {
    const hide = () => {
      if (document.hidden) pause('page_hidden');
      else if (live.current && performance.now() >= live.current.deadline)
        finish('timeout');
    };
    const leave = () => finish('lesson_changed', undefined, true);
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
    sendText: async () => false,
  };
}
