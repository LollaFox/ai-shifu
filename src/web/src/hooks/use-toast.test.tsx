import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastAction } from '@/components/ui/Toast';
import { Toaster } from '@/components/ui/Toaster';
import { toast, toastOnce } from './use-toast';

let mockPathname = '/current-page';

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));

describe('toast duration', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockPathname = '/current-page';
  });

  afterEach(() => {
    act(() => {
      toast({ title: 'cleanup', duration: 0 }).dismiss();
      jest.runOnlyPendingTimers();
    });
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    ['verification', 'shield-alert'],
    ['input', 'pencil-line'],
    ['access', 'lock-keyhole'],
    ['rate', 'gauge'],
    ['capacity', 'gauge'],
    ['balance', 'gauge'],
    ['usage', 'layers'],
    ['network', 'wifi-off'],
    ['pending', 'timer'],
    ['billing', 'credit-card'],
    ['unavailable', 'cloud-off'],
    ['unknown', 'circle-help'],
    ['operation', 'circle-alert'],
  ] as const)(
    'renders the %s icon as decoration alongside the error message',
    (failureCategory, icon) => {
      const { container } = render(<Toaster />);
      act(() => {
        toast({
          title: 'Error message',
          variant: 'destructive',
          'data-failure-category': failureCategory,
        });
      });
      expect(screen.getByText('Error message')).toBeVisible();
      expect(container.querySelector('svg.lucide-' + icon)).toHaveAttribute(
        'aria-hidden',
        'true',
      );
    },
  );

  it('keeps a zero-duration toast and its action visible past the provider default', () => {
    const timeoutSpy = jest.spyOn(window, 'setTimeout');
    const retryLabel = 'Retry refresh';
    render(<Toaster />);

    act(() => {
      toast({
        title: 'Rate added, but refresh failed',
        variant: 'destructive',
        duration: 0,
        action: (
          <ToastAction altText='Retry refreshing the rate list'>
            {retryLabel}
          </ToastAction>
        ),
      });
    });

    expect(
      screen.getByText('Rate added, but refresh failed'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: retryLabel }),
    ).toBeInTheDocument();

    act(() => {
      jest.advanceTimersByTime(6000);
    });

    expect(
      screen.getByText('Rate added, but refresh failed'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: retryLabel }),
    ).toBeInTheDocument();
    expect(
      timeoutSpy.mock.calls.some(
        ([, delay]) => delay === Number.POSITIVE_INFINITY,
      ),
    ).toBe(false);
  });

  it('starts the next failure toast timer after a focused toast is dismissed', () => {
    render(<Toaster />);
    act(() => {
      toast({
        title: 'First failure',
        variant: 'validation',
        duration: 4000,
      });
    });
    const close = screen.getByRole('button');
    close.focus();
    fireEvent.click(close);
    expect(screen.queryByText('First failure')).not.toBeInTheDocument();

    const region = screen.getByRole('region');
    act(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      fireEvent.pointerLeave(region);
    });

    act(() => {
      toast({
        title: 'Second failure',
        variant: 'validation',
        duration: 4000,
      });
    });
    const second = screen.getByText('Second failure');
    act(() => {
      jest.advanceTimersByTime(3999);
    });
    expect(second).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(second).not.toBeInTheDocument();
  });

  it('keeps a validation toast open past its timeout until the swipe is released', async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    render(<Toaster />);
    act(() => {
      toast({ title: 'Image code expired', variant: 'validation' });
    });
    const notice = within(screen.getByRole('list')).getByRole('status');
    // jsdom has no pointer capture. The whole drag stays on this toast.
    notice.setPointerCapture = () => {};
    notice.hasPointerCapture = () => false;

    act(() => jest.advanceTimersByTime(3000));
    await user.pointer([
      { target: notice, coords: { x: 0, y: 0 }, keys: '[MouseLeft>]' },
      { coords: { x: 20, y: 0 } },
    ]);
    act(() => jest.advanceTimersByTime(2000));
    expect(notice).toBeVisible();

    await user.pointer({ coords: { x: 80, y: 0 } });
    expect(notice).toBeInTheDocument();
    await user.pointer('[/MouseLeft]');
    expect(notice).not.toBeInTheDocument();
    expect(notice.style.getPropertyValue('--swipe-remaining')).toMatch(/px$/);
    expect(notice.style.getPropertyValue('--swipe-duration')).toMatch(/ms$/);
  });

  it.each([
    ['validation', 4000],
    ['destructive', 4000],
  ] as const)(
    'fades the %s toast only on close-button dismissal',
    (variant, duration) => {
      render(<Toaster />);
      const showFailure = () => {
        act(() => {
          toast({ title: 'Image code expired', variant });
        });
        return within(screen.getByRole('list')).getByRole('status');
      };

      const clicked = showFailure();
      fireEvent.click(screen.getByRole('button'));
      expect(clicked).toHaveAttribute('data-closed-by', 'button');

      const timedOut = showFailure();
      act(() => {
        jest.advanceTimersByTime(duration - 1);
      });
      expect(timedOut).toBeInTheDocument();
      act(() => {
        jest.advanceTimersByTime(1);
      });
      expect(timedOut).not.toBeInTheDocument();
      expect(timedOut).not.toHaveAttribute('data-closed-by');

      const escaped = showFailure();
      fireEvent.keyDown(escaped, { key: 'Escape' });
      expect(escaped).not.toBeInTheDocument();
      expect(escaped).not.toHaveAttribute('data-closed-by');
    },
  );

  it.each(['default', 'destructive'] as const)(
    'applies the reading curve to ordinary %s toasts',
    variant => {
      const message = 'x'.repeat(78);
      render(<Toaster />);
      act(() => {
        toast({ title: message, variant });
      });
      const notice = within(screen.getByRole('list')).getByRole('status');
      act(() => jest.advanceTimersByTime(7900));
      expect(notice).toBeInTheDocument();
      act(() => jest.advanceTimersByTime(100));
      expect(notice).not.toBeInTheDocument();
    },
  );

  it('dismisses a finite-duration toast on schedule', () => {
    render(<Toaster />);

    act(() => {
      toast({ title: 'Temporary notice', duration: 100 });
    });
    expect(screen.getByText('Temporary notice')).toBeInTheDocument();

    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(screen.queryByText('Temporary notice')).not.toBeInTheDocument();
  });

  it('dismisses a route-scoped permanent toast after navigation', async () => {
    const { rerender } = render(<Toaster />);

    act(() => {
      toast({
        title: 'Credit notice',
        duration: 0,
        dismissOnNavigation: true,
      });
    });
    expect(screen.getByText('Credit notice')).toBeInTheDocument();

    act(() => {
      mockPathname = '/next-page';
      rerender(<Toaster />);
    });

    await waitFor(() => {
      expect(screen.queryByText('Credit notice')).not.toBeInTheDocument();
    });
  });
});

describe('toastOnce', () => {
  afterEach(() => {
    act(() => {
      toast({ title: 'cleanup', duration: 0 }).dismiss();
    });
  });

  it('suppresses duplicates while the previous toast is still visible', () => {
    const first = toastOnce({
      dedupeKey: 'ai-service-unavailable',
      title: 'first',
      duration: 0,
    });
    const second = toastOnce({
      dedupeKey: 'ai-service-unavailable',
      title: 'second',
      duration: 0,
    });

    expect(second.id).toBe(first.id);
  });

  it('suppresses permanent duplicates until the previous toast is dismissed', () => {
    jest.useFakeTimers();
    const first = toastOnce({
      dedupeKey: 'credit-insufficient:teacher:7101',
      dedupeWindowMs: Number.POSITIVE_INFINITY,
      title: 'first',
      duration: 0,
    });

    act(() => {
      jest.advanceTimersByTime(60_000);
    });

    const duplicate = toastOnce({
      dedupeKey: 'credit-insufficient:teacher:7101',
      dedupeWindowMs: Number.POSITIVE_INFINITY,
      title: 'duplicate',
      duration: 0,
    });
    expect(duplicate.id).toBe(first.id);

    act(() => first.dismiss());
    const afterDismiss = toastOnce({
      dedupeKey: 'credit-insufficient:teacher:7101',
      dedupeWindowMs: Number.POSITIVE_INFINITY,
      title: 'after dismiss',
      duration: 0,
    });
    expect(afterDismiss.id).not.toBe(first.id);
    jest.useRealTimers();
  });

  it('re-shows a deduped toast after the previous toast is dismissed', () => {
    const first = toastOnce({
      dedupeKey: 'ai-service-unavailable',
      title: 'first',
      duration: 0,
    });

    act(() => {
      first.dismiss();
    });

    const second = toastOnce({
      dedupeKey: 'ai-service-unavailable',
      title: 'second',
      duration: 0,
    });

    expect(second.id).not.toBe(first.id);
  });

  it('re-shows a deduped toast after another toast replaces the previous one', () => {
    const first = toastOnce({
      dedupeKey: 'ai-service-unavailable',
      title: 'first',
      duration: 0,
    });

    toast({ title: 'replacement', duration: 0 });

    const second = toastOnce({
      dedupeKey: 'ai-service-unavailable',
      title: 'second',
      duration: 0,
    });

    expect(second.id).not.toBe(first.id);
  });
});
