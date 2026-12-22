import { useEffect, useRef } from 'react';
import { useState } from '../state/public.ts';
import { writeClipboardText } from './clipboard.ts';

/** A menu can override the default text per item and share feedback on its trigger. */
export function useCopyText(text: string, clearAfterMs?: number) {
  const [feedback, setFeedback] = useState<{ status: string } | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    setFeedback(null);
    return () => { generation.current += 1; };
  }, [text, setFeedback]);
  useEffect(() => {
    if (feedback === null || clearAfterMs === undefined) return;
    const timer = setTimeout(() => setFeedback(null), clearAfterMs);
    return () => clearTimeout(timer);
  }, [feedback, clearAfterMs, setFeedback]);

  async function copy(value = text) {
    const request = ++generation.current;
    try {
      await writeClipboardText(value);
      if (request === generation.current) setFeedback({ status: 'Copied' });
    } catch {
      if (request === generation.current) setFeedback({ status: 'Copy failed' });
    }
  }

  return { copy, status: feedback?.status ?? '' };
}
