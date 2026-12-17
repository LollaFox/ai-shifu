import { requestFailureCategory } from '@/lib/toast-variant';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import apiService from '@/api';
import { useToast } from '@/hooks/use-toast';
import i18n from '@/i18n';

const CAPTCHA_INCORRECT = 1009;
const CAPTCHA_EXPIRED = 1010;

type CaptchaErrorKey =
  | 'module.auth.captchaRequired'
  | 'server.user.checkCodeError'
  | 'server.user.checkCodeExpired';

type ApiEnvelope<T> = {
  code?: number;
  data?: T;
  message?: string;
  msg?: string;
};

type CaptchaChallenge = {
  captcha_id: string;
  image: string;
  expires_in: number;
};

type CaptchaTicket = {
  captcha_ticket: string;
  expires_in: number;
};

type ApiError = Error & {
  code?: number;
};

const unwrapApiPayload = <T>(response: ApiEnvelope<T> | T): T => {
  const maybeEnvelope = response as ApiEnvelope<T>;
  if (typeof maybeEnvelope?.code === 'number') {
    if (maybeEnvelope.code !== 0) {
      const error = new Error(
        maybeEnvelope.message || maybeEnvelope.msg || 'Captcha request failed',
      ) as ApiError;
      error.code = maybeEnvelope.code;
      throw error;
    }
    return maybeEnvelope.data as T;
  }
  return response as T;
};

export function useCaptchaTicket(enabled = true, active = true) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [captcha, setCaptcha] = useState<CaptchaChallenge | null>(null);
  const [captchaCode, setCaptchaCode] = useState('');
  const [isCaptchaLoading, setIsCaptchaLoading] = useState(false);
  const [needsReplacement, setNeedsReplacement] = useState(false);
  const currentChallenge = useRef<CaptchaChallenge | null>(null);
  const latestRefresh = useRef<symbol | null>(null);

  const clearCaptcha = useCallback(() => {
    currentChallenge.current = null;
    setCaptcha(null);
    setCaptchaCode('');
  }, []);

  useLayoutEffect(() => {
    return () => {
      currentChallenge.current = null;
      latestRefresh.current = null;
    };
  }, [enabled]);

  const refreshCaptcha = useCallback(
    async (options?: {
      clearCode?: boolean;
      clearOnFailure?: boolean;
      skipErrorToast?: boolean;
    }) => {
      const request = Symbol();
      latestRefresh.current = request;
      setIsCaptchaLoading(true);
      try {
        const response = await (options?.skipErrorToast
          ? apiService.getCaptcha({}, { skipErrorToast: true })
          : apiService.getCaptcha({}));
        const challenge = unwrapApiPayload<CaptchaChallenge>(response);
        if (latestRefresh.current === request) {
          currentChallenge.current = challenge;
          setCaptcha(challenge);
          setNeedsReplacement(false);
          if (options?.clearCode ?? true) {
            setCaptchaCode('');
          }
        }
        return challenge;
      } catch (error) {
        if (options?.clearOnFailure && latestRefresh.current === request) {
          clearCaptcha();
        }
        throw error;
      } finally {
        if (latestRefresh.current === request) {
          setIsCaptchaLoading(false);
        }
      }
    },
    [clearCaptcha],
  );

  useEffect(() => {
    if (enabled) {
      void refreshCaptcha({ clearOnFailure: true }).catch(() => {});
    }
  }, [enabled, refreshCaptcha]);

  useEffect(() => {
    if (enabled && active && needsReplacement && !isCaptchaLoading) {
      setNeedsReplacement(false);
      void refreshCaptcha({ skipErrorToast: true }).catch(() => {
        // The learner can use the existing refresh button if this request fails.
      });
    }
  }, [active, enabled, isCaptchaLoading, needsReplacement, refreshCaptcha]);

  const verifyCaptcha = useCallback(
    async (
      onRejected?: (key: CaptchaErrorKey) => void,
      onNetworkFailure?: () => void,
      isCurrentVisit?: () => boolean,
    ): Promise<string | null> => {
      if (!captcha?.captcha_id || !captchaCode.trim()) {
        const message = t('module.auth.captchaRequired');
        toast({
          'data-failure-category': 'verification',
          title: message,
          variant: 'destructive',
        });
        onRejected?.('module.auth.captchaRequired');
        return null;
      }

      try {
        const response = await apiService.verifyCaptcha(
          {
            captcha_id: captcha.captcha_id,
            captcha_code: captchaCode.trim(),
            language: i18n.language,
          },
          { skipErrorToast: true },
        );
        const ticket = unwrapApiPayload<CaptchaTicket>(response).captcha_ticket;
        if (isCurrentVisit && !isCurrentVisit()) {
          if (ticket && currentChallenge.current === captcha) {
            // Verification consumed this challenge even though its visit ended.
            clearCaptcha();
            setNeedsReplacement(true);
          }
          return null;
        }
        return ticket;
      } catch (error) {
        if (isCurrentVisit && !isCurrentVisit()) return null;
        const code =
          error instanceof Error && 'code' in error ? error.code : undefined;
        if (code === CAPTCHA_INCORRECT || code === CAPTCHA_EXPIRED) {
          const key =
            code === CAPTCHA_INCORRECT
              ? 'server.user.checkCodeError'
              : 'server.user.checkCodeExpired';
          const message = t(key);
          toast({
            'data-failure-category': 'verification',
            title: message,
            variant: 'destructive',
          });
          onRejected?.(key);
        } else {
          const category = requestFailureCategory(
            error,
            error instanceof TypeError ? 'network' : 'verification',
          );
          if (category === 'network') {
            onNetworkFailure?.();
          }
          toast({
            'data-failure-category': category,
            title: t('module.auth.captchaVerifyFailed'),
            description: error instanceof Error ? error.message : undefined,
            variant: 'destructive',
          });
        }
        return null;
      }
    },
    [captcha, captchaCode, clearCaptcha, t, toast],
  );

  return {
    captchaId: captcha?.captcha_id ?? '',
    captchaImage: captcha?.image ?? '',
    captchaCode,
    setCaptchaCode,
    isCaptchaLoading,
    refreshCaptcha,
    verifyCaptcha,
  };
}
