import { useCommandPaletteSelection } from '../../../ui/command-palette/selection.ts';
import { IconButton } from '../../../ui/button/public.tsx';
import {
  CommandPaletteEmpty, CommandPaletteFooter, CommandPaletteGroup, CommandPaletteInput, CommandPaletteItem, CommandPaletteList, MatchedText,
} from '../../../ui/command-palette/public.tsx';
import { Kbd } from '../../../ui/kbd/public.tsx';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { useRef, type KeyboardEvent } from 'react';

import type { QuickOpenEntry, QuickOpenQuery } from '../../../../../core/domain/quick-open.ts';
import { parseFileOpenInput, isFilePath, type ReportFileLinkTarget } from '../../../../../core/domain/report-file.ts';
import { Dialog } from '../../../ui/dialog/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { useState } from '../../../ui/state/public.ts';
import styles from './quick-open.module.css';

/** Each mount is one Dialog lifetime, including Escape handling and focus restoration. */
export function QuickOpen({ input, onInputChange, mode, entries, busy, staleDirectory, searchPending,
  emptyMessage, onOpen, onClose }: Readonly<{
  input: string;
  onInputChange: (value: string) => void;
  mode: QuickOpenQuery;
  entries: readonly QuickOpenEntry[];
  busy: boolean;
  staleDirectory: boolean;
  searchPending: boolean;
  emptyMessage: string;
  onOpen: (target: ReportFileLinkTarget) => void;
  onClose: () => void;
}>) {
  const [activePath, setActivePath] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const explicitIndex = entries.findIndex(entry => entry.path === activePath);
  const directPath = mode.kind === 'directory' && !['', '.', '..'].includes(mode.prefix);
  const defaultIndex = directPath && entries[0]?.path !== mode.target.path ? -1 : 0;
  const selected = searchPending ? -1 : Math.max(defaultIndex, explicitIndex);
  const current = entries[selected];
  const completion = current ?? entries[0];
  const canChoose = !searchPending && (!staleDirectory || explicitIndex >= 0);
  const { listId, listRef, optionId, moveSelection, pointAt } = useCommandPaletteSelection({
    count: entries.length, selected, enabled: !searchPending,
    select: index => setActivePath(entries[index].path),
  });
  const change = (value: string) => { setActivePath(null); onInputChange(value); };
  const complete = (entry: { path: string; isDirectory: boolean }) => {
    const suffix = input.trimStart().slice(mode.target.path.length);
    change(entry.path + (entry.isDirectory && !entry.path.endsWith('/') ? '/' : '') + suffix);
  };
  const choose = (entry: Pick<QuickOpenEntry, 'path'> & { isDirectory?: boolean }) => {
    if (!isFilePath(entry.path)) return;
    if (entry.isDirectory) {
      complete({ path: entry.path, isDirectory: true });
    } else {
      onClose();
      onOpen({ ...mode.target, path: entry.path });
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (moveSelection(event)) return;
    const key = event.key.toLowerCase();
    if (key === 'tab' && !event.shiftKey && completion !== undefined && canChoose) {
      event.preventDefault();
      complete(completion);
    } else if (key === 'enter') {
      event.preventDefault();
      if (current !== undefined && canChoose) choose(current);
      else if (directPath) {
        const target = parseFileOpenInput(input);
        if (target !== null) choose(target);
      }
    }
  };
  const rows = entries.map((entry, index) => {
    const isActive = index === selected;
    return <CommandPaletteItem key={entry.path} id={optionId(index)}
      aria-label={entry.path} className={styles.option} active={isActive} onClick={() => choose(entry)}
      onMouseMove={event => pointAt(event, index)}>
      <span className={styles.rowContent} title={entry.path}>
        <span className={styles.entryIcon}><Icon name={entry.isDirectory ? 'folder' : 'file'} size="sm" /></span>
        <span className={styles.filename}>
          <MatchedText text={entry.name} positions={entry.positions} offset={entry.path.length - entry.name.length} />
        </span>
        {entry.directory !== '' && <span className={styles.directory}>
          <MatchedText text={entry.directory} positions={entry.positions} />
        </span>}
      </span>
    </CommandPaletteItem>;
  });
  const recentCount = entries.findIndex(entry => entry.group !== 'Recent');
  const grouped = entries.length > 0 && entries[0].group !== null;
  const split = recentCount < 0 ? entries.length : recentCount;

  return <Dialog open purpose="info" origin={{ kind: 'surface-center' }} placement="top" wide="medium" flush hideTitleRow
    title="Open a file" onClose={onClose} initialFocusRef={inputRef}>
    <CommandPaletteInput ref={inputRef} label="File path or name"
      placeholder="File path or name" value={input} onValueChange={change} onKeyDown={onKeyDown}
      aria-controls={listId} aria-expanded={entries.length > 0}
      aria-activedescendant={current === undefined ? undefined : optionId(selected)}
      endContent={<>
        {busy && <ActivityIndicator state="working" spoken="Loading files" />}
        <IconButton label="Close" type="button" variant="ghost" size="sm" icon={<Icon name="close" size="sm" />} onClick={onClose} />
      </>} />
    <CommandPaletteList id={listId} ref={listRef} label="Files" aria-hidden={entries.length === 0 || undefined}>
      {grouped ? <>
        {split > 0 && <CommandPaletteGroup heading="Recent">{rows.slice(0, split)}</CommandPaletteGroup>}
        {split < rows.length && <CommandPaletteGroup heading="Files">{rows.slice(split)}</CommandPaletteGroup>}
      </> : rows}
    </CommandPaletteList>
    {!busy && entries.length === 0 && <CommandPaletteEmpty>{emptyMessage}</CommandPaletteEmpty>}
    <CommandPaletteFooter className={styles.footer}>
      <span><span className={styles.keyGroup}><Kbd>↑</Kbd><Kbd>↓</Kbd></span> Navigate</span>
      <span><Kbd>Enter</Kbd> Open</span>
      <span><Kbd>Tab</Kbd> Complete</span>
      <span><Kbd>:line</Kbd> Go to line</span>
      <span className={styles.footerDismiss}><Kbd>Esc</Kbd> Close</span>
    </CommandPaletteFooter>
  </Dialog>;
}
