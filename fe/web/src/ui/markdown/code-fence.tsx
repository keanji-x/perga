import { MarkdownCode } from '../code/public.tsx';
import { useState } from '../state/public.ts';
import { classifyFence, type FenceView } from './fence-preview.ts';
import { MermaidDiagram } from './mermaid-diagram.tsx';
import { HtmlPreview, SvgPreview } from './sandbox-preview.tsx';
import styles from './markdown.module.css';

const PREVIEW_LABEL = Object.freeze({ html: 'HTML', svg: 'SVG', mermaid: 'Mermaid' });

export function CodeFence({ code, language, meta, previews }: Readonly<{
  code: string;
  language?: string;
  meta?: string;
  previews: boolean;
}>) {
  const fence = previews ? classifyFence(language, meta, code) : null;
  if (fence === null) return <MarkdownCode code={code} language={language} />;
  return <PreviewableFence key={fence.kind} code={code} kind={fence.kind} defaultView={fence.defaultView} />;
}

function PreviewableFence({ code, kind, defaultView }: Readonly<{
  code: string;
  kind: keyof typeof PREVIEW_LABEL;
  defaultView: FenceView;
}>) {
  const [override, setOverride] = useState<Readonly<{ view: FenceView; code: string }> | null>(null);
  const [trackedCode, setTrackedCode] = useState(code);
  if (trackedCode !== code) {
    setTrackedCode(code);
    if (defaultView === 'source') setOverride(null);
  }
  const view = defaultView === 'source'
    ? override?.code === code ? override.view : 'source'
    : override?.view ?? 'preview';
  const label = PREVIEW_LABEL[kind];
  const controls = <div className={styles.fenceViews} role="group" aria-label={`${label} view`}>
    <button type="button" aria-pressed={view === 'preview'} onClick={() => setOverride({ view: 'preview', code })}>Preview</button>
    <button type="button" aria-pressed={view === 'source'} onClick={() => setOverride({ view: 'source', code })}>Source</button>
  </div>;
  const preview = view === 'source' ? undefined : {
    label,
    content: kind === 'mermaid' ? <MermaidDiagram code={code} />
      : kind === 'html' ? <HtmlPreview code={code} /> : <SvgPreview code={code} />,
  };
  return <MarkdownCode code={code} language={kind === 'svg' ? 'xml' : kind}
    toolbarActions={controls} preview={preview} />;
}
