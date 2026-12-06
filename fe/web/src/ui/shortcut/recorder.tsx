import { useEffect, useRef, type Ref } from 'react';
import { Kbd } from '../kbd/public.tsx';
import { isImeKeyEvent } from '../utils/public.ts';
import { VisuallyHidden } from '../visually-hidden/public.tsx';
import styles from './recorder.module.css';

export type ShortcutRecorderProps = Readonly<{
  ariaLabel: string;
  displayValue: string | null;
  emptyLabel?: string;
  recordingLabel?: string;
  recording: boolean;
  statusMessage?: string | null;
  invalid?: boolean;
  describedBy?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  onStartRecording: () => void;
  onCancelRecording: () => void;
  /** Returns `true` when the keydown event was consumed as a chord, `false` when ignored. */
  onCaptureEvent: (event: KeyboardEvent) => boolean;
}>;

/** Business-agnostic key-chord recorder button. Captures keydown in capture phase while recording. */
export function ShortcutRecorder({
  ariaLabel,
  displayValue,
  emptyLabel = 'Not set',
  recordingLabel = 'Press shortcut…',
  recording,
  statusMessage,
  invalid = false,
  describedBy,
  buttonRef,
  onStartRecording,
  onCancelRecording,
  onCaptureEvent,
}: ShortcutRecorderProps) {
  const localRef = useRef<HTMLButtonElement | null>(null);

  const assignRef = (node: HTMLButtonElement | null) => {
    localRef.current = node;
    if (typeof buttonRef === 'function') buttonRef(node);
    else if (buttonRef !== undefined && buttonRef !== null) {
      buttonRef.current = node;
    }
  };

  useEffect(() => {
    if (!recording) return;
    if (document.activeElement !== localRef.current) {
      localRef.current?.focus();
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeKeyEvent(event)) return;
      if (event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!event.repeat) onCancelRecording();
        return;
      }
      if (onCaptureEvent(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recording, onCancelRecording, onCaptureEvent]);

  return (
    <span className={styles.wrap}>
      <button
        ref={assignRef}
        type="button"
        className={[
          styles.recorder,
          recording && styles.recording,
          invalid && styles.invalid,
        ].filter(Boolean).join(' ')}
        aria-label={ariaLabel}
        aria-pressed={recording}
        aria-describedby={describedBy}
        data-nc-shortcut-recording={recording ? '' : undefined}
        data-nc-shortcut-invalid={invalid ? '' : undefined}
        onClick={() => {
          if (recording) onCancelRecording();
          else onStartRecording();
        }}
        onBlur={() => {
          if (recording) onCancelRecording();
        }}
      >
        {recording ? (
          <span className={styles.prompt}>{recordingLabel}</span>
        ) : displayValue !== null ? (
          <Kbd>{displayValue}</Kbd>
        ) : (
          <span className={styles.empty}>{emptyLabel}</span>
        )}
      </button>
      <VisuallyHidden role="status" aria-live="polite">{statusMessage ?? ''}</VisuallyHidden>
    </span>
  );
}
