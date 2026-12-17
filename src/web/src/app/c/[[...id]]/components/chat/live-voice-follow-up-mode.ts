import type { LiveVoiceFollowUpController } from '@/components/live-follow-up/use-live-voice-follow-up';
import type { ChatContentItem } from '@/types/chat-ui';

// Saved history rows carry run_event_seq, including zero. Legacy elements
// rebuilt for display have a generated ID that the transcription API rejects.
export function hasDictationAnchor(item: ChatContentItem | undefined) {
  return !!item && (!item.isHistory || item.run_event_seq != null);
}

// A typed exchange can keep Live open with the learner's microphone off.
export function liveVoiceBlocksDictation(live?: LiveVoiceFollowUpController) {
  return (
    !!live &&
    (live.microphonePending ||
      live.microphoneMode !== 'off' ||
      live.textPending ||
      (live.open && live.state !== 'ended' && live.state !== 'listening'))
  );
}

export const resolveLiveVoiceFollowUpAvailability = ({
  followUpMode,
  isClassroomMode,
}: {
  followUpMode: 'text' | 'live_voice' | 'disabled';
  isClassroomMode: boolean;
}) => {
  const configured = followUpMode !== 'text';
  return {
    configured,
    supported: followUpMode === 'live_voice' && !isClassroomMode,
  };
};

export type FollowUpPresentationMode = 'text' | 'live_voice' | 'disabled';

export const resolveFollowUpPresentationMode = ({
  configured,
  supported,
}: {
  configured: boolean;
  supported: boolean;
}): FollowUpPresentationMode => {
  if (!configured) {
    return 'text';
  }
  return supported ? 'live_voice' : 'disabled';
};

export const hasLiveVoiceFollowUpHistory = (askList: unknown): boolean =>
  Array.isArray(askList) && askList.length > 0;
