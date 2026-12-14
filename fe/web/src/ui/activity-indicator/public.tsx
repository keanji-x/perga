import { VisuallyHidden } from '../visually-hidden/public.tsx';

import styles from './activity-indicator.module.css';

export type ActivityState = 'failed' | 'attention' | 'working' | 'unread' | 'quiet';

/** A static settings verdict whose adjacent text supplies the label. */
export function StatusDot({ tone }: Readonly<{ tone: 'success' | 'attention' | 'neutral' }>) {
  return <span className={`${styles.dot} ${styles[tone]}`} aria-hidden="true" />;
}

/**
 * The visual counterpart of an activity state; by default the owning control supplies the accessible
 * label and the marker is decorative. `spoken` is rendered visually hidden after the marker where no
 * owning control names the fact; this primitive is domain-free and may not import the vocabulary.
 */
export function ActivityIndicator({ state, workingKind = 'agent', spoken = null }: Readonly<{
  state: ActivityState;
  workingKind?: 'agent' | 'flow' | 'watch';
  spoken?: string | null;
}>) {
  if (state === 'quiet') return null;
  return (
    <>
      {state === 'working'
        ? <svg className={styles[workingKind]} data-nc-activity={state} data-nc-working-kind={workingKind}
            aria-hidden="true" viewBox={workingKind === 'flow' ? '0 0 16 12' : workingKind === 'watch' ? '0 0 12 12' : '0 0 14 14'}>
            {workingKind === 'flow' && <>
              <circle cx="2.5" cy="6" r="1.85" fill="currentColor" />
              <circle cx="8" cy="6" r="1.85" fill="currentColor" />
              <circle cx="13.5" cy="6" r="1.85" fill="currentColor" />
            </>}
            {workingKind === 'watch' && <circle cx="6" cy="6" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.45" />}
            {workingKind === 'agent' && <path d="M 7 1.75 A 5.25 5.25 0 1 1 1.75 7" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />}
          </svg>
        : <span className={`${styles.dot} ${styles[state]}`} data-nc-activity={state} aria-hidden="true" />}
      {spoken !== null && <VisuallyHidden>{spoken}</VisuallyHidden>}
    </>
  );
}
