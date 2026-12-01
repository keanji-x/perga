import type { ReactNode } from 'react';
import type { BuiltinMetricsView } from '../../../../../core/domain/report-editorial.ts';
import { Prose } from '../../../ui/prose/public.tsx';
import { scaleFraction } from './primitives.tsx';
import styles from './editorial.module.css';

function Sparkline({ values, tone }: Readonly<{
  values: readonly number[];
  tone?: BuiltinMetricsView['items'][number]['tone'];
}>) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const coordinates = values.map((value, index) => {
    const x = 1 + 70 * index / (values.length - 1);
    const y = 17 - 16 * scaleFraction(value, min, max);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  return (
    <svg aria-hidden="true" className={`${styles.sparkline} ${styles.tone}`} data-nc-tone={tone} viewBox="0 0 72 18">
      <polyline points={coordinates.join(' ')} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  );
}

export function EditorialMetrics({ payload, title, renderMarkdown }: Readonly<{
  payload: BuiltinMetricsView;
  title?: string | null;
  renderMarkdown?: (markdown: string, key: string) => ReactNode;
}>) {
  const heading = payload.title?.trim() || title?.trim();
  return (
    <section className={styles.measurement} aria-label={heading || 'Metrics'}>
      {heading && <h3 className={styles.measurementTitle}>{heading}</h3>}
      {payload.summary && (
        renderMarkdown?.(payload.summary, 'metrics-summary') ?? <Prose density="compact"><p>{payload.summary}</p></Prose>
      )}
      <dl className={styles.metricsGrid} data-nc-columns={payload.items.length >= 5 ? 3 : undefined}>
        {payload.items.map(({ label, value, delta, tone, note, sparkline }, index) => (
          <div className={styles.metric} key={index}>
            <dt className={styles.metricLabel}>{label}</dt>
            <dd className={styles.metricValues}>
              <span className={styles.metricValue}>{value}</span>
              {delta && <span className={`${styles.metricDelta} ${styles.tone}`} data-nc-tone={tone}>{delta}</span>}
            </dd>
            {note && <dd className={styles.metricNote} title={note}>{note}</dd>}
            {sparkline != null && <dd><Sparkline values={sparkline} tone={tone} /></dd>}
          </div>
        ))}
      </dl>
    </section>
  );
}
