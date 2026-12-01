import type { CSSProperties, ReactNode } from 'react';
import type { BuiltinScaleView } from '../../../../../core/domain/report-editorial.ts';
import { Prose } from '../../../ui/prose/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { scaleFraction } from './primitives.tsx';
import styles from './editorial.module.css';

function tickPositions(values: readonly number[], position: (value: number) => number) {
  const ticks = values.map((value, index) => ({ index, x: position(value), lane: 0 }));
  const laneEnds: number[] = [];

  // Keep tick centres on their true values. Nearby ticks get separate rows
  // and a stem back to the rail, including points at exactly the same value.
  for (const tick of [...ticks].sort((a, b) => a.x - b.x)) {
    const freeLane = laneEnds.findIndex((end) => tick.x - end >= 16);
    tick.lane = freeLane === -1 ? laneEnds.length : freeLane;
    laneEnds[tick.lane] = tick.x;
  }

  return { ticks, lanes: laneEnds.length };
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
  const { ticks, lanes } = tickPositions(values, position);
  const spanStart = position(minPoint);
  const spanEnd = position(maxPoint);
  const heading = payload.title?.trim() || title?.trim();
  return (
    <section className={styles.measurement} aria-label={heading || 'Scale'}>
      {heading && <h3 className={styles.measurementTitle}>{heading}</h3>}
      {payload.summary && (
        renderMarkdown?.(payload.summary, 'scale-summary') ?? <Prose density="compact"><p>{payload.summary}</p></Prose>
      )}
      <div className={styles.scalePlot} style={{ '--scale-lanes': lanes } as CSSProperties}>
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
        {ticks.map(({ index, x, lane }) => {
          const point = points[index];
          const display = pointDisplay(point, unit);
          const label = point.label?.trim();
          return (
            <div key={index} className={styles.scaleTickPosition} style={{ left: `${x}%`, '--scale-lane': lane } as CSSProperties}>
              {lane > 0 && <span className={styles.scaleStem} aria-hidden="true" />}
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
