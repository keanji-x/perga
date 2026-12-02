import type { TrackActivitySource } from '../../../../../core/domain/activity.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { companionLayout } from '../../../ui/panel-card/context.tsx';
import styles from './activity-locator.module.css';

type LocatorProps = Readonly<{
  sources: readonly TrackActivitySource[];
  onReveal: (source: TrackActivitySource) => void;
}>;

const targetIcons = Object.freeze({ conversation: 'chat', task: 'tasks', workspace: 'warning' } as const);

function ActivityLocatorRow({ source, onReveal }: Readonly<{
  source: TrackActivitySource;
  onReveal: LocatorProps['onReveal'];
}>) {
  return <button type="button" className={`${companionLayout('row')} ${styles.row}`} aria-label={`${source.label} ${source.reason}`}
    title={`${source.label} · ${source.reason}`} onClick={() => onReveal(source)}>
    <span className={`${companionLayout('icon')} ${styles.icon}`} aria-hidden="true">
      <Icon name={targetIcons[source.target.kind]} size="sm" />
    </span>
    <span className={`${companionLayout('label')} ${styles.text}`}>
      <span className={companionLayout('name')}>{source.label}</span>
      <span className={companionLayout('suffix')}>{source.reason}</span>
    </span>
    <span className={companionLayout('status')}><ActivityIndicator state={source.state} /></span>
    <span className={`${companionLayout('action')} ${styles.arrow}`}><Icon name="arrow-right" size="sm" /></span>
  </button>;
}

export function ActivityLocator({ sources, onReveal }: LocatorProps) {
  const waiting = sources.filter(source => source.state !== 'working');
  if (waiting.length === 0) return null;
  return <div data-nc-activity-locator="" role="region" aria-label="Needs you"
    className={styles.locator} data-nc-tone={waiting[0].state}>
    <div className={`${companionLayout('row')} ${companionLayout('heading')}`}><p className={companionLayout('eyebrow')}>Needs you</p></div>
    {waiting.map(source => <ActivityLocatorRow key={source.id} source={source} onReveal={onReveal} />)}
  </div>;
}
