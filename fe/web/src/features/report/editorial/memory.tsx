import type { ReactNode } from 'react';
import {
  filterMemoryEntries,
  formatMemoryDate,
  formatMemoryQuoteHeading,
  isTrackSourceId,
  repeatsSummary,
  shortenTrackSourceId,
  type BuiltinMemoryView,
  type ReportMemoryEntry,
} from '../../../../../core/domain/report-memory.ts';
import { Icon } from '../../../ui/icon/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import styles from './memory.module.css';

type MemoryEntryContent = Readonly<{
  renderMarkdown?: (markdown: string, key: string) => ReactNode;
  onOpenTrack?: (trackId: string) => void;
}>;

function EntryHeading({ entry }: Readonly<{ entry: ReportMemoryEntry }>) {
  const date = formatMemoryDate(entry.updatedAtMs);
  return <>
    <h3 className={styles.title}>{entry.title}</h3>
    <span className={styles.meta}>
      <code className={styles.ref}>{entry.ref}</code>
      {entry.tags.map(tag => <span className={styles.tag} key={tag}>{tag}</span>)}
      {date !== null && <time dateTime={date}>{date}</time>}
    </span>
    {entry.summary && !repeatsSummary(entry) && <span className={styles.dek}>{entry.summary}</span>}
  </>;
}

function EntryBody({ entry, renderMarkdown, onOpenTrack }: MemoryEntryContent & Readonly<{ entry: ReportMemoryEntry }>) {
  return <div className={styles.body}>
    {renderMarkdown === undefined ? entry.body : renderMarkdown(entry.body, entry.ref)}
    {entry.sources.length > 0 && <footer className={styles.sources}>
      <span className={styles.sourcesLabel}>Sources</span>
      {entry.sources.map((source, index) => isTrackSourceId(source) && onOpenTrack !== undefined
        ? <button type="button" className={styles.sourceLink} key={index} title={source}
            aria-label={`Open Track ${source}`} onClick={() => onOpenTrack(source)}>{shortenTrackSourceId(source)}</button>
        : <span className={styles.tag} key={index}>{source}</span>)}
    </footer>}
  </div>;
}

export function EditorialMemory({ payload, ...content }: MemoryEntryContent & Readonly<{ payload: BuiltinMemoryView }>) {
  const [query, setQuery] = useState('');
  const [openRefs, setOpenRefs] = useState<ReadonlySet<string>>(() => new Set());
  const { kind, entries } = payload;
  if (entries.length === 0) {
    return <p className={styles.empty}>{kind === 'pinned' ? 'No pinned entries.' : 'No notes or topics.'}</p>;
  }

  if (kind === 'pinned') {
    return <div className={styles.pinned}>
      {entries.map(entry => <article key={entry.ref} className={styles.card}
        data-nc-quote-heading={formatMemoryQuoteHeading(entry)}>
        <header><EntryHeading entry={entry} /></header>
        <EntryBody entry={entry} {...content} />
      </article>)}
    </div>;
  }

  const searchable = entries.length > 6;
  const visible = filterMemoryEntries(entries, searchable ? query : '');
  return <>
    {searchable && <input type="search" className={styles.search} aria-label="Filter notes and topics"
      placeholder="Filter notes and topics" value={query} onChange={event => setQuery(event.currentTarget.value)} />}
    {visible.length === 0 && <p className={styles.empty} role="status">No matching notes or topics.</p>}
    <div className={styles.topics}>
      {visible.map(entry => {
        const open = openRefs.has(entry.ref);
        return <details key={entry.ref} className={styles.topic} data-nc-preserve-collapsed=""
          data-nc-quote-heading={formatMemoryQuoteHeading(entry)} open={open} onToggle={event => {
            const expanded = event.currentTarget.open;
            setOpenRefs(previous => {
              if (previous.has(entry.ref) === expanded) return previous;
              const next = new Set(previous);
              if (expanded) next.add(entry.ref);
              else next.delete(entry.ref);
              return next;
            });
          }}>
          <summary className={styles.summary}>
            <span className={styles.chevron} aria-hidden="true"><Icon name="chevron-right" size="sm" /></span>
            <EntryHeading entry={entry} />
          </summary>
          {open && <EntryBody entry={entry} {...content} />}
        </details>;
      })}
    </div>
  </>;
}
