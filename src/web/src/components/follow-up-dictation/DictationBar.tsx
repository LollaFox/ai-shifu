import { useEffect, useRef, type RefObject } from 'react';
import { ArrowUp, Loader2, Mic, Square, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { useFollowUpDictation } from './use-follow-up-dictation';
import styles from './DictationBar.module.scss';

type Dictation = ReturnType<typeof useFollowUpDictation>;

export function DictateButton({
  start,
  disabled,
}: {
  start: Dictation['start'];
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <button
      type='button'
      className={styles.mic}
      disabled={disabled}
      aria-label={t('module.chat.dictationStart')}
      onKeyDown={event => {
        if (event.repeat) event.preventDefault();
      }}
      onClick={() => void start()}
    >
      <Mic
        size={21}
        aria-hidden
      />
    </button>
  );
}

function InputWaveform({ levels }: { levels: RefObject<number[]> }) {
  const path = useRef<SVGPathElement>(null);
  useEffect(() => {
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let frame = 0;
    const draw = () => {
      const samples = levels.current ?? [];
      const bars = Array.from({ length: 64 }, (_, i) => {
        const height = motion?.matches
          ? 2
          : 1 + (samples[samples.length - 64 + i] ?? 0) * 13;
        return `M${2 + i * 4} ${16 - height}v${height * 2}`;
      });
      path.current?.setAttribute('d', bars.join(' '));
      if (!motion?.matches) frame = requestAnimationFrame(draw);
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      draw();
    };
    sync();
    motion?.addEventListener('change', sync);
    return () => {
      cancelAnimationFrame(frame);
      motion?.removeEventListener('change', sync);
    };
  }, [levels]);
  return (
    <svg
      className={styles.wave}
      aria-hidden
      viewBox='0 0 256 32'
      preserveAspectRatio='none'
    >
      <path
        ref={path}
        stroke='currentColor'
        strokeWidth={2}
        strokeLinecap='round'
      />
    </svg>
  );
}

export function DictationBar({ dictation }: { dictation: Dictation }) {
  const { t } = useTranslation();
  const { phase, cancel, finish, levels } = dictation;
  const recording = phase === 'recording';
  return (
    <div
      className={styles.bar}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          cancel();
        }
        if (event.repeat) event.preventDefault();
      }}
    >
      <span
        className='sr-only'
        role='status'
      >
        {recording
          ? t('module.chat.dictationRecording')
          : phase === 'starting'
            ? t('module.chat.dictationStart')
            : t('module.chat.dictationPending')}
      </span>
      <button
        type='button'
        className={styles.discard}
        autoFocus
        aria-label={t('module.chat.dictationCancel')}
        onClick={cancel}
      >
        <X
          size={18}
          aria-hidden
        />
      </button>
      {recording ? (
        <InputWaveform levels={levels} />
      ) : (
        <Loader2
          className='motion-safe:animate-spin mx-auto'
          size={19}
          aria-hidden
        />
      )}
      {recording && (
        <button
          type='button'
          className={styles.stop}
          aria-label={t('module.chat.dictationStop')}
          onClick={() => finish('stop')}
        >
          <Square
            aria-hidden
            fill='currentColor'
            size={13}
          />
        </button>
      )}
      <button
        type='button'
        className={styles.send}
        disabled={!recording}
        aria-label={t('module.chat.liveVoiceSend')}
        onClick={() => finish('send')}
      >
        <ArrowUp
          size={18}
          aria-hidden
        />
      </button>
    </div>
  );
}
