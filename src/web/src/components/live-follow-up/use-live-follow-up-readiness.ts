'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  getLiveFollowUpReadiness,
  getLiveFollowUpOwner,
  LIVE_OWNER_CHANNEL,
  type LiveProvider,
} from '@/lib/live-voice-follow-up';

export type LiveReadinessState =
  | 'busy'
  | 'checking'
  | 'ready'
  | 'warming'
  | 'unavailable';

/** Probe only; never activates audio, requests permission, or mints credentials. */
export const useLiveFollowUpReadiness = (
  scope: string,
  provider?: LiveProvider,
  active = false,
) => {
  const [enabledScope, setEnabledScope] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState({
    scope,
    state: 'checking' as LiveReadinessState,
  });
  const prepare = useCallback(() => setEnabledScope(scope), [scope]);
  const refresh = useCallback(() => {
    setSnapshot({ scope, state: 'checking' });
    setEnabledScope(scope);
    setRevision(value => value + 1);
  }, [scope]);

  useEffect(() => {
    if (enabledScope !== scope || !scope || active) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: AbortController | undefined;
    const probe = async () => {
      if (disposed || document.hidden) return;
      abort = new AbortController();
      const current = abort;
      const timeout = setTimeout(() => current.abort(), 5000);
      let delay = 30000;
      let ready = false;
      try {
        const result = await getLiveFollowUpReadiness(current.signal, provider);
        const owner =
          provider && result.status === 'ready' && !current.signal.aborted
            ? await getLiveFollowUpOwner(current.signal)
            : undefined;
        if (disposed || current.signal.aborted) return;
        ready = result.status === 'ready';
        const busy =
          owner?.operation_status === 'issued' ||
          owner?.operation_status === 'pending';
        if (owner?.operation_status === 'pending')
          delay = owner.retry_after_ms ?? delay;
        setSnapshot({
          scope,
          state: busy
            ? 'busy'
            : ready
              ? 'ready'
              : result.status === 'warming'
                ? 'warming'
                : 'unavailable',
        });
        if (Number.isFinite(result.retry_after_ms))
          delay = Math.min(30000, Math.max(1000, result.retry_after_ms!));
      } catch {
        if (!disposed && !document.hidden && abort === current)
          setSnapshot({ scope, state: 'unavailable' });
      } finally {
        clearTimeout(timeout);
        if (abort === current) {
          abort = undefined;
          // Other devices cannot broadcast here. Reuse the readiness refresh
          // for them and for browsers without BroadcastChannel support.
          if (!disposed && !document.hidden && (!ready || provider))
            timer = setTimeout(probe, delay);
        }
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      abort?.abort();
      abort = undefined;
      if (!document.hidden) void probe();
    };
    let channel: BroadcastChannel | undefined;
    if (provider) {
      try {
        channel = new BroadcastChannel(LIVE_OWNER_CHANNEL);
        channel.onmessage = visibility;
      } catch {
        /* Cross-device readiness checks still apply. */
      }
    }
    document.addEventListener('visibilitychange', visibility);
    void probe();
    return () => {
      channel?.close();
      disposed = true;
      clearTimeout(timer);
      abort?.abort();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [enabledScope, revision, scope, provider, active]);

  return {
    readiness:
      snapshot.scope === scope ? snapshot.state : ('checking' as const),
    prepare,
    refresh,
  };
};
