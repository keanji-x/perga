import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import type { BuiltinScaleView } from '../../../../../core/domain/report-editorial.ts';
import { Prose } from '../../../ui/prose/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { scaleFraction } from './primitives.tsx';
import styles from './editorial.module.css';

function layoutScaleTicks(plot: HTMLDivElement) {
  const plotWidth = plot.clientWidth;
  const ticks = Array.from(plot.querySelectorAll<HTMLElement>('[data-nc-scale-tick]'), (tick) => {
    const label = tick.querySelector<HTMLElement>('[data-nc-scale-label]')!;
    const button = tick.querySelector('button')!;
    const x = tick.offsetLeft;
    const labelWidth = label.offsetWidth;
    const labelLeft = Math.max(0, Math.min(x - labelWidth / 2, plotWidth - labelWidth));
    return {
      tick,
      labelLeft,
      x,
      left: Math.min(labelLeft, x - button.offsetWidth / 2),
      right: Math.max(labelLeft + labelWidth, x + button.offsetWidth / 2),
      height: button.offsetHeight + label.offsetHeight,
    };
  }).sort((a, b) => a.x - b.x);
  const lanes: (typeof ticks)[] = [];

  // Keep each marker at its true value and clamp the text to the plot edges.
  // Use actual text and target widths to place crowded ticks on separate lanes.
  for (const tick of ticks) {
    const lane = lanes.find((items) => items.every((item) => tick.left >= item.right + 6 || item.left >= tick.right + 6));
    if (lane === undefined) lanes.push([tick]);
    else lane.push(tick);
  }

  let offset = 0;
  for (const lane of lanes) {
    for (const { tick, labelLeft, x } of lane) {
      tick.style.setProperty('--scale-lane-offset', `${offset}px`);
      tick.style.setProperty('--scale-label-offset', `${labelLeft - x}px`);
    }
    offset += Math.max(...lane.map(({ height }) => height));
  }
  plot.style.setProperty('--scale-tick-space', `${offset}px`);
}

function pointDisplay(point: { value: number; display?: string | null }, unit?: string | null): string {
  return point.display?.trim() || `${point.value}${unit ? ` ${unit}` : ''}`;
}

export function EditorialScale({ payload, title, renderMarkdown }: Readonly<{
  payload: BuiltinScaleView;
  title?: string | null;
  renderMarkdown?: (markdown: string, key: string) => ReactNode;
}>) {
  const { points, current, unit } = payload;
  const plotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const plot = plotRef.current;
    if (plot === null) return;
    const layout = () => layoutScaleTicks(plot);
    layout();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(layout);
    observer.observe(plot);
    for (const label of plot.querySelectorAll('[data-nc-scale-label]')) observer.observe(label);
    return () => observer.disconnect();
  }, [points, current?.value, unit]);
  const [selected, setSelected] = useState<number | null>(null);
  const emphasis = points.findIndex((point) => point.emphasis);
  const defaultIndex = emphasis === -1 ? points.findIndex((point) => Boolean(point.note?.trim())) : emphasis;
  const activeIndex = selected !== null && selected < points.length ? selected : defaultIndex;
  const active = points[activeIndex];
  const values = points.map(({ value }) => value);
  const minPoint = Math.min(...values);
  const maxPoint = Math.max(...values);
  const min = Math.min(minPoint, current?.value ?? minPoint);
  const max = Math.max(maxPoint, current?.value ?? maxPoint);
  const position = (value: number) => 6 + 88 * scaleFraction(value, min, max);
  const spanStart = position(minPoint);
  const spanEnd = position(maxPoint);
  const heading = payload.title?.trim() || title?.trim();
  return (
    <section className={styles.measurement} aria-label={heading || 'Scale'}>
      {heading && <h3 className={styles.measurementTitle}>{heading}</h3>}
      {payload.summary && (
        renderMarkdown?.(payload.summary, 'scale-summary') ?? <Prose density="compact"><p>{payload.summary}</p></Prose>
      )}
      <div ref={plotRef} className={styles.scalePlot}>
        {current != null && (
          <>
            <div className={styles.scaleCurrent} style={{ '--scale-x': `${position(current.value)}%` } as CSSProperties}>
              <strong>{pointDisplay(current, unit)}</strong>
              {' '}{current.label?.trim() || 'Current'}
            </div>
            <span aria-hidden="true" className={styles.scalePin} style={{ left: `${position(current.value)}%` }} />
          </>
        )}
        <div className={styles.scaleRail} aria-hidden="true" />
        <div className={styles.scaleSpan} aria-hidden="true" style={{ left: `${spanStart}%`, width: `${spanEnd - spanStart}%` }} />
        {points.map((point, index) => {
          const display = pointDisplay(point, unit);
          const label = point.label?.trim();
          return (
            <div key={index} className={styles.scaleTickPosition} data-nc-scale-tick style={{ left: `${position(point.value)}%` }}>
              <span className={styles.scaleStem} aria-hidden="true" />
              <button
                type="button"
                className={`${styles.scaleTick} ${styles.tone}`}
                data-nc-tone={point.tone}
                data-nc-emphasis={point.emphasis || undefined}
                aria-label={label ? `${label} · ${display}` : display}
                aria-pressed={activeIndex === index}
                onClick={() => { setSelected(index); }}
                onFocus={() => { setSelected(index); }}
              >
                <span aria-hidden="true" />
              </button>
              <span className={`${styles.scaleTickLabel} ${styles.tone}`} data-nc-tone={point.tone} data-nc-scale-label aria-hidden="true">
                {display}
              </span>
            </div>
          );
        })}
      </div>
      <div className={styles.scaleNote} aria-live="polite">
        {active && (
          <span title={[active.label?.trim(), pointDisplay(active, unit), active.note?.trim()].filter(Boolean).join(' · ')}>
            {active.label?.trim() && <>{active.label.trim()} · </>}
            <strong>{pointDisplay(active, unit)}</strong>
            {active.note?.trim() && <> · {active.note.trim()}</>}
          </span>
        )}
      </div>
    </section>
  );
}
