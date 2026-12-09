import { useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import type { BuiltinSankeyView } from '../../../../../core/domain/report-editorial.ts';
import {
  computeSankeyConnectedSet, computeSankeyLayout, formatSankeyValue, SANKEY_MIN_WIDTH,
} from '../../../../../core/domain/report-sankey.ts';
import { Prose } from '../../../ui/prose/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import editorial from './editorial.module.css';
import styles from './sankey.module.css';

export function EditorialSankey({ payload, title, renderMarkdown }: Readonly<{
  payload: BuiltinSankeyView;
  title?: string | null;
  renderMarkdown?: (markdown: string, key: string) => ReactNode;
}>) {
  const scroller = useRef<HTMLDivElement>(null);
  const ribbons = useRef(new Map<string, SVGPathElement>());
  const [width, setWidth] = useState(SANKEY_MIN_WIDTH);
  const [hovered, setHovered] = useState<string>();
  const [focused, setFocused] = useState<string>();
  const [pinned, setPinned] = useState<string>();
  useLayoutEffect(() => {
    const element = scroller.current!;
    const measure = () => setWidth(Math.max(SANKEY_MIN_WIDTH, element.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const layout = useMemo(() => computeSankeyLayout(payload, width), [payload, width]);
  const findLink = (key?: string) => layout.links.find(link => link.key === key);
  const pinnedLink = findLink(pinned);
  if (pinned !== undefined && !pinnedLink) setPinned(undefined);
  if (hovered !== undefined && !findLink(hovered)) setHovered(undefined);
  if (focused !== undefined && !findLink(focused)) setFocused(undefined);
  const active = pinnedLink ?? findLink(hovered) ?? findLink(focused);
  const connected = active && computeSankeyConnectedSet(layout.links, active);
  const labels = new Map(payload.nodes.map(node => [node.id, node.label]));
  const labelLink = (link: (typeof layout.links)[number]) =>
    `${labels.get(link.source)} → ${labels.get(link.target)} · ${formatSankeyValue(link.value, payload.unit)}`;
  const nodeAmount = (node: (typeof layout.nodes)[number]) =>
    node.display ?? formatSankeyValue(node.amount, payload.unit);
  const lastEmphasized = layout.nodes.findLast(node => node.emphasis);
  const ledger = active ? [labelLink(active), active.note] : lastEmphasized ? [
    lastEmphasized.label, nodeAmount(lastEmphasized),
    formatSankeyValue(lastEmphasized.amount / layout.baseValue * 100, '%'),
    lastEmphasized.delta, lastEmphasized.note,
  ] : [];
  const heading = payload.title?.trim() || title?.trim();
  const togglePin = (key: string) => setPinned(current => current === key ? undefined : key);
  const clear = () => {
    setPinned(undefined);
    setHovered(undefined);
    setFocused(undefined);
  };
  const unpin = () => {
    (ribbons.current.get(pinned ?? '') ?? scroller.current)?.focus();
    clear();
  };
  return (
    <section className={editorial.measurement} aria-label={heading || 'Sankey'}>
      {heading && <h3 className={editorial.measurementTitle}>{heading}</h3>}
      {payload.summary && (
        renderMarkdown?.(payload.summary, 'sankey-summary') ?? <Prose density="compact"><p>{payload.summary}</p></Prose>
      )}
      <div className={styles.scroller} ref={scroller} role="group" aria-label="Flow chart"
        /* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard readers need a tab stop to scroll the chart. */
        tabIndex={0}>
        <div className={styles.stage} style={{ width: layout.width, height: layout.height }}>
          <svg width={layout.width} height={layout.height}>
            {layout.links.map(link => (
              <path
                key={link.key}
                ref={element => {
                  if (element) ribbons.current.set(link.key, element);
                  else ribbons.current.delete(link.key);
                }}
                className={styles.ribbon}
                d={link.path}
                strokeWidth={link.width}
                data-nc-tone={link.tone}
                data-nc-emphasis={link.emphasis || undefined}
                data-nc-flow-state={connected ? (connected.has(link.key) ? 'active' : 'dimmed') : undefined}
                role="button"
                tabIndex={0}
                aria-label={labelLink(link)}
                aria-pressed={pinnedLink?.key === link.key}
                onPointerEnter={() => setHovered(link.key)}
                onPointerLeave={() => setHovered(undefined)}
                onFocus={() => setFocused(link.key)}
                onBlur={() => setFocused(undefined)}
                onClick={() => togglePin(link.key)}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    clear();
                  } else if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    if (!event.repeat) togglePin(link.key);
                  }
                }}
              />
            ))}
            {layout.nodes.map(node => (
              <rect key={node.id} className={styles.bar} data-nc-tone={node.tone}
                x={node.x} y={node.y} width={node.width} height={node.height} aria-hidden="true" />
            ))}
          </svg>
          {layout.nodes.map(node => {
            const amount = nodeAmount(node);
            const ratio = node.amount / layout.baseValue;
            const share = node.internal && Math.abs(ratio - 1) < 1e-6 ? null : formatSankeyValue(ratio * 100, '%');
            return (
              <div key={node.id} className={styles.nodeLabel} data-nc-side={node.side} data-nc-tone={node.tone}
                data-nc-emphasis={node.emphasis || undefined} style={{ left: node.labelX, top: node.labelY, width: node.labelWidth }}
                title={[node.label, amount, share, node.delta, node.note].filter(Boolean).join(' · ')}>
                <div>{node.label}{node.delta && <span> {node.delta}</span>}</div>
                <div><strong>{amount}</strong>{share && <span> · {share}</span>}</div>
              </div>
            );
          })}
        </div>
      </div>
      <div className={styles.ledger}>
        <div aria-live="polite">{ledger.filter(Boolean).join(' · ')}</div>
        {pinnedLink && <button type="button" onClick={unpin} onKeyDown={event => {
          if (event.key === 'Escape') unpin();
        }}>Unpin</button>}
      </div>
    </section>
  );
}
