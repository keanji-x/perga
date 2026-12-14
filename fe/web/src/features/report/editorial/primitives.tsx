import type { ReactNode } from 'react';
import type {
  EditorialCheck,
  EditorialListItem,
  EditorialListStatus,
} from '../../../../../core/domain/report-editorial.ts';
import type { ReportTaskRow } from '../../../../../core/domain/track-task-inventory.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { Prose, proseClasses } from '../../../ui/prose/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import styles from './editorial.module.css';

export function scaleFraction(value: number, min: number, max: number): number {
  if (min === max) return 0.5;
  const range = max - min;
  return Number.isFinite(range)
    ? (value - min) / range
    : (value / 2 - min / 2) / (max / 2 - min / 2);
}

export function defaultStatusLabel(status: Exclude<EditorialListStatus, 'running'>): string {
  switch (status) {
    case 'done': return 'Done';
    case 'blocked': return 'Blocked';
    case 'pending': return 'Pending';
  }
}

function composeItemMarkdown(item: EditorialListItem): string {
  const parts: string[] = [];
  if (item.summary != null && item.summary.trim() !== '') {
    parts.push(item.summary.trim());
  }
  if (item.bullets != null && item.bullets.length > 0) {
    parts.push(item.bullets.map((bullet) => `- ${bullet}`).join('\n'));
  }
  if (item.note != null && item.note.trim() !== '') {
    parts.push(item.note.trim());
  }
  return parts.join('\n\n');
}

export function resolveItemSessionId(item: EditorialListItem, taskRows?: readonly ReportTaskRow[]): string | null {
  const matchedTask = item.taskKey != null
    ? taskRows?.find((row) => row.key === item.taskKey)
    : undefined;
  return item.sessionId ?? matchedTask?.execution?.workerCardId ?? matchedTask?.workerCardId ?? null;
}

function GateMarker({ status }: Readonly<{ status: EditorialCheck['status'] }>) {
  switch (status) {
    case 'pass':
      return <span className={styles.gateCheckIcon} aria-hidden="true"><Icon name="check" size="sm" /></span>;
    case 'running':
      return <ActivityIndicator state="working" workingKind="flow" spoken="Flow running" />;
    case 'fail':
      return <span className={styles.gateFailIcon} aria-hidden="true">×</span>;
    case 'pending':
      return <span className={styles.gatePendingDot} aria-hidden="true" />;
  }
}

export function EditorialItemBody({
  item,
  renderText,
  renderMarkdown,
}: Readonly<{
  item: EditorialListItem;
  renderText?: (text: string) => ReactNode;
  renderMarkdown?: (markdown: string, key: string) => ReactNode;
}>) {
  const text = (value: string) => (renderText !== undefined ? renderText(value) : value);
  const bodyMarkdown = composeItemMarkdown(item);
  if (bodyMarkdown === '') return null;
  if (renderMarkdown !== undefined) return renderMarkdown(bodyMarkdown, `editorial-${item.id}`);
  return (
    <Prose density="compact">
      {item.summary != null && item.summary.trim() !== '' && <p>{text(item.summary)}</p>}
      {item.bullets != null && item.bullets.length > 0 && (
        <ul className={proseClasses.list}>
          {item.bullets.map((bullet, idx) => <li key={idx}>{text(bullet)}</li>)}
        </ul>
      )}
      {item.note != null && item.note.trim() !== '' && <p>{text(item.note)}</p>}
    </Prose>
  );
}

export function EditorialGateStrip({
  itemId,
  checks,
  activeGateKey,
  onSelectGateKey,
  renderText,
}: Readonly<{
  itemId: string;
  checks: readonly EditorialCheck[];
  activeGateKey: string | null;
  onSelectGateKey: (key: string | null) => void;
  renderText?: (text: string) => ReactNode;
}>) {
  if (checks.length === 0) return null;
  const text = (value: string) => (renderText !== undefined ? renderText(value) : value);
  const activeGate = checks.find((_, idx) => `${itemId}-${idx}` === activeGateKey) ?? null;

  return (
    <footer className={styles.gateStrip} aria-label="Gate verification citations">
      <div className={styles.gateCitationList}>
        <span className={styles.gatePrefix}>Gates</span>
        {checks.map((check, idx) => {
          const key = `${itemId}-${idx}`;
          const hasEvidence = (check.command != null && check.command.trim() !== '')
            || (check.output != null && check.output.trim() !== '');
          const isActive = activeGateKey === key;
          if (!hasEvidence) {
            return (
              <span key={key} className={styles.gateCite}>
                <GateMarker status={check.status} />
                <span>{text(check.label)}</span>
                {check.detail != null && <span className={styles.gateDetailText}>{check.detail}</span>}
              </span>
            );
          }
          return (
            <button
              key={key}
              type="button"
              aria-expanded={isActive}
              className={`${styles.gateCite} ${styles.gateCiteInteractive} ${isActive ? styles.gateCiteActive : ''}`}
              onClick={() => { onSelectGateKey(isActive ? null : key); }}
            >
              <GateMarker status={check.status} />
              <span>{text(check.label)}</span>
              {check.detail != null && <span className={styles.gateDetailText}>{check.detail}</span>}
            </button>
          );
        })}
      </div>

      {activeGate !== null && (
        <div className={styles.gateFootnote} role="region" aria-label={`${activeGate.label} output`}>
          {activeGate.command != null && activeGate.command.trim() !== '' && (
            <p className={styles.gateFootnoteCmd}>$ {activeGate.command}</p>
          )}
          {activeGate.output != null && activeGate.output.trim() !== '' && (
            <pre className={styles.gateFootnoteOut}>{activeGate.output}</pre>
          )}
        </div>
      )}
    </footer>
  );
}
