import { useEffect, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { classHighlighter, highlightTree } from '@lezer/highlight';
import { MARKDOWN_CODE_HIGHLIGHT_LIMITS } from './language.ts';
import { limitedHighlightLabel, useCodeLanguage } from './use-language.ts';
import { useState } from '../state/public.ts';
import { CopyCodeButton } from './copy-button.tsx';
import type { CodeTheme, ReadOnlyCodeProps } from './types.ts';
import styles from './code.module.css';

export { resolveCodeLanguage, exceedsCodeHighlightLimits, CODE_HIGHLIGHT_LIMITS } from './language.ts';
export type { CodeSource } from './language.ts';
export { useCodeLanguage } from './use-language.ts';

export type { CodeTheme, ReadOnlyCodeProps, ReadOnlyCodeSelection } from './types.ts';

function hostTheme(): CodeTheme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}
function subscribeTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => { observer.disconnect(); };
}

/** Owns only presentation. No file reads, navigation, search adapter, or edit lifecycle.
 * The host may set a theme; otherwise changes to its declared data-theme are observed.
 * Source is always preserved while the display/grammar loads. */
export function ReadOnlyCode({ theme, ...props }: ReadOnlyCodeProps) {
  const currentTheme = useSyncExternalStore(subscribeTheme, hostTheme, () => 'dark' as const);
  const [Pane, setPane] = useState<ComponentType<ReadOnlyCodeProps> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    // A resolved effect import displays immediately; Suspense's reveal delay adds
    // ~300 ms to a transient preview even when its editor chunk is already cached.
    import('./read-only-pane.tsx').then(
      module => { if (!cancelled) setPane(() => module.ReadOnlyPane); },
      () => { if (!cancelled) setFailed(true); },
    );
    return () => { cancelled = true; };
  }, [setPane, setFailed]);
  if (Pane !== null) return <Pane {...props} theme={theme ?? currentTheme} />;
  return <div className={styles.code}>
    <div className={styles.toolbar}>
      <span>{failed ? 'Plain text · code display unavailable' : 'Loading code…'}</span>
      {props.copyAction ?? <CopyCodeButton text={props.text} />}
    </div>
    <pre className={styles.fallback}><code>{props.text}</code></pre>
  </div>;
}

const MARKDOWN_TOKEN_SPAN_LIMIT = 12000;

/** Renders a Markdown code fence with its optional language label. */
export function MarkdownCode({ code, language, toolbarActions, preview }: Readonly<{
  code: string;
  language?: string;
  toolbarActions?: ReactNode;
  preview?: Readonly<{ label: string; content: ReactNode }>;
}>) {
  const showingSource = preview === undefined;
  const { support, status, label } = useCodeLanguage(
    { kind: 'language', value: showingSource ? language ?? '' : '' },
    showingSource ? code : '', MARKDOWN_CODE_HIGHLIGHT_LIMITS,
  );
  const content = useMemo(() => {
    if (support === null) return code;
    const tokens: [from: number, to: number, classes: string][] = [];
    highlightTree(support.language.parser.parse(code), classHighlighter, (from, to, classes) => {
      if (tokens.length <= MARKDOWN_TOKEN_SPAN_LIMIT) tokens.push([from, to, classes]);
    });
    // Reject dense fences before allocating any React elements.
    if (tokens.length > MARKDOWN_TOKEN_SPAN_LIMIT) return null;
    const nodes: ReactNode[] = [];
    let end = 0;
    for (const [from, to, classes] of tokens) {
      if (from > end) nodes.push(code.slice(end, from));
      nodes.push(<span key={from} className={classes}>{code.slice(from, to)}</span>);
      end = to;
    }
    if (end < code.length) nodes.push(code.slice(end));
    return nodes;
  }, [code, support]);
  const sourceStatus = content === null ? 'limited' : status;
  const sourceLanguage = content === null ? '' : support?.language.name ?? '';
  return <div className={styles.code} data-nc-code-status={showingSource ? sourceStatus : undefined}
    data-nc-code-language={showingSource ? sourceLanguage : undefined}>
    <div className={styles.toolbar}>
      <span>{preview?.label ?? (content === null ? limitedHighlightLabel : label)}</span>
      {toolbarActions !== undefined && <div className={styles.toolbarActions}>{toolbarActions}</div>}
      <CopyCodeButton text={code} />
    </div>
    {preview === undefined ? <pre className={styles.markdownCode} aria-label="Code"
      /* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard readers need a tab stop to scroll long or wide code blocks. */
      tabIndex={0}><code>{content ?? code}</code></pre> : preview.content}
  </div>;
}
