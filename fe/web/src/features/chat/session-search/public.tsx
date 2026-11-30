import { useMemo, useRef } from 'react';
import type { SessionSearchItemDto } from '../../../../../core/api/generated/wire.ts';
import { conversationDisplayTitle } from '../../../../../core/domain/conversation.ts';
import { createRelativeTimeFormatters, formatRelativeTimestamp } from '../../../../../core/domain/relative-time.ts';
import { sessionSearchMatchPositions } from '../../../../../core/domain/session-search.ts';
import { trackDisplayTitle } from '../../../../../core/domain/track.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { Badge } from '../../../ui/badge/public.tsx';
import { Button, IconButton } from '../../../ui/button/public.tsx';
import {
  CommandPaletteEmpty, CommandPaletteFooter, CommandPaletteInput, CommandPaletteItem, CommandPaletteList, MatchedText,
} from '../../../ui/command-palette/public.tsx';
import { useCommandPaletteSelection } from '../../../ui/command-palette/selection.ts';
import { Dialog } from '../../../ui/dialog/public.tsx';
import { ErrorBox } from '../../../ui/error-box/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { Kbd } from '../../../ui/kbd/public.tsx';
import { SegmentedControl, SegmentedControlItem } from '../../../ui/segmented-control/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import { isImeKeyEvent } from '../../../ui/utils/public.ts';
import styles from './session-search.module.css';

const scopeLabels = Object.freeze({ area: 'Current Area', track: 'Current Track', all: 'All' });
export type SessionSearchScope = keyof typeof scopeLabels;

export function SessionSearchPalette({
  input, onInputChange, scope, scopes, onScopeChange, items, loading, error, onRetry, onLoadMore, loadingMore,
  onClose, onChoose, nowMs,
}: Readonly<{
  input: string;
  onInputChange: (value: string) => void;
  scope: SessionSearchScope;
  scopes: readonly SessionSearchScope[];
  onScopeChange: (value: SessionSearchScope) => void;
  items: readonly SessionSearchItemDto[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onLoadMore?: () => void;
  loadingMore: boolean;
  onClose: () => void;
  onChoose: (item: SessionSearchItemDto) => void;
  nowMs?: number;
}>) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const formatters = useMemo(createRelativeTimeFormatters, []);
  const [openedAt] = useState(() => Date.now());
  const selected = Math.max(0, items.findIndex(item => item.sessionId === activeId));
  const current = items[selected];
  const { listId, listRef, optionId, moveSelection, pointAt } = useCommandPaletteSelection({
    count: items.length, selected: current === undefined ? -1 : selected,
    select: index => setActiveId(items[index].sessionId),
  });

  const changeScope = (next: SessionSearchScope) => {
    setActiveId(null);
    onScopeChange(next);
  };
  const canLoadMore = onLoadMore !== undefined && error === null;
  return <Dialog open purpose="info" origin={{ kind: 'surface-center' }} placement="top" wide="medium" flush hideTitleRow
    title="Search conversations" onClose={onClose} initialFocusRef={inputRef}>
    <CommandPaletteInput ref={inputRef} label="Search conversations" placeholder="Search conversations"
      value={input} onValueChange={value => { setActiveId(null); onInputChange(value); }}
      aria-controls={listId} aria-expanded={items.length > 0}
      aria-activedescendant={current === undefined ? undefined : optionId(selected)}
      onKeyDown={event => {
        if (scopes.length > 1 && !event.ctrlKey && !event.metaKey && !isImeKeyEvent(event.nativeEvent)) {
          const { key, altKey, shiftKey } = event;
          const index = scopes.indexOf(scope);
          if (altKey && (key === 'ArrowRight' || key === 'ArrowLeft')) {
            const step = key === 'ArrowLeft' ? -1 : 1;
            event.preventDefault();
            changeScope(scopes[(index + step + scopes.length) % scopes.length]);
            return;
          }
          if (!altKey && key === 'Tab') {
            const next = index + (shiftKey ? -1 : 1);
            if (next >= 0 && next < scopes.length) {
              event.preventDefault();
              changeScope(scopes[next]);
              return;
            }
          }
        }
        if (moveSelection(event) || event.key !== 'Enter') return;
        event.preventDefault();
        if (current !== undefined) onChoose(current);
      }}
      endContent={<>
        {loading && <ActivityIndicator state="working" spoken="Searching conversations" />}
        <IconButton label="Close" variant="ghost" size="sm" icon={<Icon name="close" size="sm" />} onClick={onClose} />
      </>} />
    <div className={styles.scopes}>
      <SegmentedControl label="Search scope" value={scope} size="sm" onChange={value => {
        const next = scopes.find(option => option === value);
        if (next !== undefined) changeScope(next);
      }}>
        {scopes.map(value => <SegmentedControlItem key={value} value={value} label={scopeLabels[value]} />)}
      </SegmentedControl>
    </div>
    <CommandPaletteList id={listId} ref={listRef} label="Conversations" aria-hidden={items.length === 0 || undefined}>
      {items.map((item, index) => {
        const trackTitle = trackDisplayTitle(item.trackTitle);
        const title = conversationDisplayTitle({ title: item.title, kind: 'agent', isLead: item.isLead }, trackTitle);
        const path = item.trackKind === 'daily' ? `Today · ${item.dailyDate ?? ''}`
          : item.trackKind === 'memory'
            ? (trackTitle !== '' && trackTitle !== 'Memory' ? `Memory / ${trackTitle}` : 'Memory')
            : `${item.areaName} / ${trackTitle}`;
        const updated = formatRelativeTimestamp(item.updatedAtMs, nowMs ?? openedAt, formatters);
        return <CommandPaletteItem key={item.sessionId} id={optionId(index)} active={index === selected}
          className={styles.option} onClick={() => onChoose(item)} onMouseMove={event => pointAt(event, index)}>
          <span className={styles.identity}>
            <span className={styles.titleRow}>
              <span className={styles.title} title={title}><MatchedText text={title} positions={sessionSearchMatchPositions(title, input)} /></span>
              {item.isLead && <Badge>Primary</Badge>}
            </span>
            <span className={styles.path} title={path}><MatchedText text={path} positions={sessionSearchMatchPositions(path, input)} /></span>
          </span>
          <span className={styles.metadata}>
            {item.archivedAtMs !== null && <Badge>Archived</Badge>}
            {item.trackClosedAtMs !== null && <Badge>Track closed</Badge>}
            {updated !== '' && <time dateTime={new Date(item.updatedAtMs).toISOString()}>{updated}</time>}
          </span>
        </CommandPaletteItem>;
      })}
    </CommandPaletteList>
    {error !== null ? <ErrorBox message={error} onRetry={onRetry} pending={loading || loadingMore} />
      : !loading && items.length === 0 && <CommandPaletteEmpty>
        {input.trim() === '' ? 'No recent conversations' : 'No matching conversations'}
      </CommandPaletteEmpty>}
    <CommandPaletteFooter className={canLoadMore ? undefined : styles.footerHintsOnly}>
      <div className={styles.hints}>
        <span><Kbd>↑</Kbd> <Kbd>↓</Kbd> Navigate</span>
        {scopes.length > 1 && <span><Kbd>Tab</Kbd> Scope</span>}
        <span><Kbd>Enter</Kbd> Open</span>
        <span><Kbd>Esc</Kbd> Close</span>
      </div>
      {canLoadMore && <Button className={styles.loadMore} label="Load more" size="sm"
        variant="tertiary" busy={loadingMore} onClick={onLoadMore} />}
    </CommandPaletteFooter>
  </Dialog>;
}
