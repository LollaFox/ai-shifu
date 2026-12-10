'use client';

import { createContext, useContext, type ReactNode } from 'react';

const PanelActive = createContext(true);

export const usePanelActive = () => useContext(PanelActive);

type PanelActivityProps = {
  active: boolean;
  children: ReactNode;
};

/** Supply activity when the enclosing panel already manages its visibility. */
export function PanelActivity({ active, children }: PanelActivityProps) {
  const parentActive = usePanelActive();
  return (
    <PanelActive.Provider value={parentActive && active}>
      {children}
    </PanelActive.Provider>
  );
}

/** Keep draft state mounted and give effects the same visibility as the panel. */
export function RetainedPanel({
  active,
  className,
  children,
}: PanelActivityProps & { className?: string }) {
  return (
    <PanelActivity active={active}>
      <div
        aria-hidden={!active}
        hidden={!active}
        className={className}
      >
        {children}
      </div>
    </PanelActivity>
  );
}
