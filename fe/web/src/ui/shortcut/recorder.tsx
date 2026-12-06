import type { Ref } from 'react';
import { Button } from '../button/public.tsx';
import { Kbd } from '../kbd/public.tsx';
import { isImeKeyEvent } from '../utils/public.ts';
import { VisuallyHidden } from '../visually-hidden/public.tsx';

export type ShortcutRecorderProps = Readonly<{
  ariaLabel: string; displayValue: string | null; recording: boolean; statusMessage?: string | null;
  describedBy?: string; buttonRef?: Ref<HTMLButtonElement>;
  onStartRecording: () => void; onCancelRecording: () => void; onCaptureEvent: (event: KeyboardEvent) => boolean;
}>;

export function ShortcutRecorder({
  ariaLabel, displayValue, recording, statusMessage, describedBy, buttonRef, onStartRecording, onCancelRecording, onCaptureEvent,
}: ShortcutRecorderProps) {
  return (
    <>
      <Button
        ref={buttonRef} variant={recording || displayValue === null ? 'secondary' : 'ghost'} size="sm" label={ariaLabel}
        aria-pressed={recording} aria-describedby={describedBy} data-nc-shortcut-recording={recording ? '' : undefined}
        onClick={(e) => { if (recording) onCancelRecording(); else { e.currentTarget.focus(); onStartRecording(); } }}
        onBlur={() => { if (recording) onCancelRecording(); }}
        onKeyDown={(e) => {
          if (!recording || isImeKeyEvent(e.nativeEvent)) return;
          if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) return;
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!e.repeat) onCancelRecording(); return; }
          if (onCaptureEvent(e.nativeEvent)) { e.preventDefault(); e.stopPropagation(); }
        }}
      >
        {recording ? 'Press shortcut…' : displayValue !== null ? <Kbd>{displayValue}</Kbd> : 'Not set'}
      </Button>
      <VisuallyHidden role="status" aria-live="polite">{statusMessage ?? ''}</VisuallyHidden>
    </>
  );
}
