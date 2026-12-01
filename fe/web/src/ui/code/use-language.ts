import { useEffect, useMemo } from 'react';
import type { LanguageDescription, LanguageSupport } from '@codemirror/language';
import { useState } from '../state/public.ts';
import { exceedsCodeHighlightLimits, resolveCodeLanguage, type CodeHighlightLimits, type CodeSource } from './language.ts';

export const limitedHighlightLabel = 'Plain text · large file';

export function useCodeLanguage(source: CodeSource, text: string, limits?: CodeHighlightLimits) {
  const description = useMemo(() => resolveCodeLanguage({ kind: source.kind, value: source.value }), [source.kind, source.value]);
  const limited = useMemo(() => exceedsCodeHighlightLimits(text, limits), [text, limits]);
  const cached = limited ? undefined : description?.support;
  const [loaded, setLoaded] = useState<Readonly<{
    description: LanguageDescription | null; support: LanguageSupport | null; failed: boolean;
  }>>({ description: null, support: null, failed: false });
  useEffect(() => {
    if (description === null || limited || cached != null) return;
    let cancelled = false;
    description.load().then(
      support => { if (!cancelled) setLoaded({ description, support, failed: false }); },
      () => { if (!cancelled) setLoaded({ description, support: null, failed: true }); },
    );
    return () => { cancelled = true; };
  }, [cached, description, limited, setLoaded]);
  const support = limited ? null : cached ?? (loaded.description === description ? loaded.support : null);
  const status = limited ? 'limited' : description === null ? 'unknown'
    : support !== null ? 'ready'
      : loaded.description === description && loaded.failed ? 'unavailable' : 'loading';
  const label = status === 'ready' ? description?.name
    : status === 'loading' ? `Loading ${description?.name}…`
      : status === 'limited' ? limitedHighlightLabel
        : status === 'unavailable' ? 'Plain text · highlighting unavailable' : 'Plain text';
  return { description, support, status, label };
}
