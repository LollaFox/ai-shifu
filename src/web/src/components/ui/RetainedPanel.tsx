'use client';

import { createContext, useContext, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

const PanelActive = createContext(true);

export const usePanelActive = () => useContext(PanelActive);

/** Keep draft state mounted and give effects the same visibility as the panel. */
export function RetainedPanel({
  active,
  preserveLayout = false,
  className,
  children,
}: {
  active: boolean;
  preserveLayout?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const parentActive = usePanelActive();
  return (
    <PanelActive.Provider value={parentActive && active}>
      <div
        aria-hidden={!active}
        hidden={!active && !preserveLayout}
        className={cn(
          className,
          !active && preserveLayout && 'invisible pointer-events-none',
        )}
      >
        {children}
      </div>
    </PanelActive.Provider>
  );
}
