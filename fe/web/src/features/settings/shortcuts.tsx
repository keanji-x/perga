import { useId, useRef } from 'react';
import {
  defaultBindingOf, findEntryConflicts, formatBindingDisplay, isCommandDefaultChord, normalizeKeyboardEvent, validateCustomChord,
  type KeyChord, type ResolvedShortcutEntry, type ShortcutCommandDescriptor, type ShortcutPlatform,
} from '../../../../core/domain/shortcuts.ts';
import { Button } from '../../ui/button/public.tsx';
import { ShortcutRecorder } from '../../ui/shortcut/public.ts';
import { useState } from '../../ui/state/public.ts';
import { SettingRow, SettingsList, SettingsPane, SettingsSection } from './pane.tsx';
import styles from './settings.module.css';

export type ShortcutSettingsActions = Readonly<{
  bind: (id: string, chord: KeyChord, replace?: boolean) => void;
  unbind: (id: string) => void;
  reset: (id: string, replace?: boolean) => void;
  resetAll: () => void;
}>;
export type ShortcutsPaneProps = Readonly<{
  entries: readonly ResolvedShortcutEntry[]; hasCustomizations: boolean; platform: ShortcutPlatform; actions: ShortcutSettingsActions;
}>;
type PendingConflict =
  | Readonly<{ kind: 'bind'; commandId: string; chord: KeyChord; conflicts: readonly ResolvedShortcutEntry[] }>
  | Readonly<{ kind: 'reset'; commandId: string; conflicts: readonly ResolvedShortcutEntry[] }>;

export function ShortcutsPane({ entries, hasCustomizations, platform, actions }: ShortcutsPaneProps) {
  const baseId = useId();
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [error, setError] = useState<Readonly<{ commandId: string; message: string }> | null>(null);
  const [conflict, setConflict] = useState<PendingConflict | null>(null);
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const focus = (id: string | undefined) => { if (id !== undefined) refs.current.get(id)?.focus(); };
  const clear = () => { setRecordingId(null); setError(null); setConflict(null); };

  const capture = (cmd: ShortcutCommandDescriptor, event: KeyboardEvent): boolean => {
    const chord = normalizeKeyboardEvent(event);
    if (chord === null) return false;
    const valid = validateCustomChord(chord);
    if (!valid.ok) { setError({ commandId: cmd.id, message: valid.reason }); return true; }
    setError(null); setRecordingId(null);
    const restore = isCommandDefaultChord(cmd, chord);
    const conflicts = findEntryConflicts(entries, cmd.id, restore ? defaultBindingOf(cmd) : { kind: 'custom', chord });
    if (conflicts.length > 0) {
      setConflict(restore ? { kind: 'reset', commandId: cmd.id, conflicts } : { kind: 'bind', commandId: cmd.id, chord, conflicts });
      return true;
    }
    setConflict(null); actions.bind(cmd.id, chord);
    return true;
  };

  const groups = [...entries.reduce((map, entry) => {
    const list = map.get(entry.command.category) ?? [];
    list.push(entry);
    return map.set(entry.command.category, list);
  }, new Map<string, ResolvedShortcutEntry[]>())];

  return (
    <SettingsPane category="shortcuts">
      {hasCustomizations && (
        <div className={styles.shortcutsToolbar}>
          <Button label="Reset all" variant="ghost" size="sm" onClick={() => { clear(); actions.resetAll(); focus(groups[0]?.[1][0]?.command.id); }} />
        </div>
      )}
      {groups.map(([category, items]) => (
        <SettingsSection key={category} title={category}>
          <SettingsList>
            {items.map(({ command, binding, isCustomized }) => {
              const rowRecording = recordingId === command.id;
              const rowError = error?.commandId === command.id ? error.message : null;
              const rowErrorId = rowError !== null ? `${baseId}-err-${command.id}` : undefined;
              const rowConflict = conflict?.commandId === command.id ? conflict : null;
              const conflictLabel = rowConflict === null ? '' : formatBindingDisplay(rowConflict.kind === 'bind' ? { kind: 'custom', chord: rowConflict.chord } : defaultBindingOf(command), platform) ?? '';
              const description = (command.description !== undefined || rowError !== null || rowConflict !== null) ? (
                <span className={styles.shortcutDescriptionStack}>
                  {command.description !== undefined && <span>{command.description}</span>}
                  {rowError !== null && <span id={rowErrorId} className={styles.error} role="alert">{rowError}</span>}
                  {rowConflict !== null && (
                    <span className={styles.shortcutConflict} role="status">
                      <span className={styles.shortcutConflictText}>
                        {`${rowConflict.kind === 'bind' ? conflictLabel : `Default shortcut (${conflictLabel})`} is already assigned to ${rowConflict.conflicts.map((i) => i.command.label).join(', ')}.`}
                      </span>
                      <span className={styles.shortcutConflictActions}>
                        <Button label="Replace" variant="primary" size="sm" onClick={() => {
                          if (rowConflict.kind === 'bind') actions.bind(rowConflict.commandId, rowConflict.chord, true);
                          else actions.reset(rowConflict.commandId, true);
                          setConflict(null); focus(command.id);
                        }} />
                        <Button label="Cancel" variant="secondary" size="sm" onClick={() => { setConflict(null); focus(command.id); }} />
                      </span>
                    </span>
                  )}
                </span>
              ) : undefined;
              return (
                <SettingRow key={command.id} title={command.label} description={description} control={
                  <span className={styles.shortcutControls}>
                    <ShortcutRecorder
                      ariaLabel={`${command.label} shortcut`} displayValue={formatBindingDisplay(binding, platform)}
                      recording={rowRecording} describedBy={rowErrorId}
                      buttonRef={(node) => { if (node === null) refs.current.delete(command.id); else refs.current.set(command.id, node); }}
                      statusMessage={rowRecording ? `Recording shortcut for ${command.label}. Press a key combination, or Escape to cancel.` : null}
                      onStartRecording={() => { setError(null); setConflict(null); setRecordingId(command.id); }}
                      onCancelRecording={() => { setError(null); setRecordingId(null); }}
                      onCaptureEvent={(e) => capture(command, e)}
                    />
                    {binding !== null && <Button label="Clear" aria-label={`Clear ${command.label} shortcut`} variant="ghost" size="sm"
                      onClick={() => { clear(); actions.unbind(command.id); focus(command.id); }} />}
                    {isCustomized && command.defaultKey !== undefined && <Button label="Reset" aria-label={`Reset ${command.label} shortcut`} variant="ghost" size="sm" onClick={() => {
                      clear();
                      const conflicts = findEntryConflicts(entries, command.id, defaultBindingOf(command));
                      if (conflicts.length > 0) { setConflict({ kind: 'reset', commandId: command.id, conflicts }); return; }
                      actions.reset(command.id); focus(command.id);
                    }} />}
                  </span>
                } />
              );
            })}
          </SettingsList>
        </SettingsSection>
      ))}
    </SettingsPane>
  );
}
