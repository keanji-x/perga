import { useEffect, useRef } from 'react';
import { useState } from '../state/public.ts';
import { writeClipboardText } from './clipboard.ts';

export function useCopyText(text: string) {
  const [status, setStatus] = useState('');
  const generation = useRef(0);
  useEffect(() => {
    setStatus('');
    return () => { generation.current += 1; };
  }, [text, setStatus]);

  async function copy() {
    const request = ++generation.current;
    try {
      await writeClipboardText(text);
      if (request === generation.current) setStatus('Copied');
    } catch {
      if (request === generation.current) setStatus('Copy failed');
    }
  }

  return { copy, status };
}
