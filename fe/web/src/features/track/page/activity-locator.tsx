import type { TrackActivitySource } from '../../../../../core/domain/activity.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import styles from './activity-locator.module.css';

type LocatorProps = Readonly<{
  sources: readonly TrackActivitySource[];
  onReveal: (source: TrackActivitySource) => void;
}>;

export function ActivityLocatorRow({ source, onReveal }: Readonly<{
  source: TrackActivitySource;
  onReveal: LocatorProps['onReveal'];
}>) {
  return <button type="button" className={styles.row} title={`${source.label} · ${source.reason}`} onClick={() => onReveal(source)}>
    <ActivityIndicator state={source.state} />
    <span className={styles.label}>{source.label}</span>
    <span className={styles.reason}>{source.reason}</span>
    <span className={styles.arrow}><Icon name="arrow-right" size="sm" /></span>
  </button>;
}

export function ActivityLocator({ sources, onReveal }: LocatorProps) {
  const waiting = sources.filter(source => source.state !== 'working');
  if (waiting.length === 0) return null;
  return <div data-nc-activity-locator="" role="region" aria-label="Needs you"
    className={styles.locator} data-nc-tone={waiting[0].state}>
    <p className={styles.eyebrow}>Needs you</p>
    {waiting.map(source => <ActivityLocatorRow key={source.id} source={source} onReveal={onReveal} />)}
  </div>;
}
