import { useCallback, useEffect, useId, useRef } from 'react';
import {
  formatBindingsDisplay, formatChordForDisplay, isDefaultRestoreChord, normalizeKeyboardEvent,
  validateCustomChord, type KeyChord, type ResolvedShortcutEntry, type ShortcutPlatform,
} from '../../../../core/domain/shortcuts.ts';
import { Button } from '../../ui/button/public.tsx';
import { ShortcutRecorder } from '../../ui/shortcut/public.ts';
import { useState } from '../../ui/state/public.ts';
import { SettingRow, SettingsList, SettingsPane, SettingsSection } from './pane.tsx';
import styles from './settings.module.css';

export type ShortcutSettingsActions = Readonly<{
  findConflicts: (commandId: string, chord: KeyChord) => readonly ResolvedShortcutEntry[];
  findResetConflicts: (commandId: string) => readonly ResolvedShortcutEntry[];
  bind: (commandId: string, chord: KeyChord, options?: Readonly<{ replaceConflicts?: boolean }>) => void;
  unbind: (commandId: string) => void;
  reset: (commandId: string, options?: Readonly<{ replaceConflicts?: boolean }>) => void;
  resetAll: () => void;
}>;

export type ShortcutsPaneProps = Readonly<{
  entries: readonly ResolvedShortcutEntry[];
  hasCustomizations: boolean;
  platform: ShortcutPlatform;
  actions: ShortcutSettingsActions;
  onBeginRecording: () => () => void;
}>;

type PendingConflict =
  | Readonly<{ kind: 'bind'; commandId: string; chord: KeyChord; conflicts: readonly ResolvedShortcutEntry[] }>
  | Readonly<{ kind: 'reset'; commandId: string; conflicts: readonly ResolvedShortcutEntry[] }>;

function formatConflictMessage(conflict: PendingConflict, defaultBindings: readonly KeyChord[], platform: ShortcutPlatform): string {
  const expectedDisplay = conflict.kind === 'bind'
    ? formatChordForDisplay(conflict.chord, platform)
    : (formatBindingsDisplay(defaultBindings, platform) ?? '');
  const subject = conflict.kind === 'bind' ? expectedDisplay : `Default shortcut (${expectedDisplay})`;
  if (conflict.conflicts.every((item) => formatBindingsDisplay(item.effectiveBindings, platform) === expectedDisplay)) {
    return `${subject} is already assigned to ${conflict.conflicts.map((item) => item.command.label).join(', ')}.`;
  }
  const details = conflict.conflicts.map((item) => {
    const binding = formatBindingsDisplay(item.effectiveBindings, platform);
    return binding !== null && binding !== expectedDisplay ? `${item.command.label} (${binding})` : item.command.label;
  }).join(', ');
  return `${subject} conflicts with ${details}.`;
}

function groupByCategory(entries: readonly ResolvedShortcutEntry[]) {
  const grouped = new Map<string, ResolvedShortcutEntry[]>();
  for (const entry of entries) {
    const list = grouped.get(entry.command.category);
    if (list === undefined) grouped.set(entry.command.category, [entry]);
    else list.push(entry);
  }
  return [...grouped.entries()];
}

export function ShortcutsPane({ entries, hasCustomizations, platform, actions, onBeginRecording }: ShortcutsPaneProps) {
  const baseId = useId();
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<Readonly<{ commandId: string; message: string }> | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const recorderRefs = useRef(new Map<string, HTMLButtonElement>());

  const isRecording = recordingId !== null;
  useEffect(() => (isRecording ? onBeginRecording() : undefined), [isRecording, onBeginRecording]);

  const focusRecorder = (commandId: string | undefined) => {
    if (commandId !== undefined) recorderRefs.current.get(commandId)?.focus();
  };
  const clearTransient = () => { setRecordingId(null); setValidationError(null); setPendingConflict(null); };
  const cancelRecording = useCallback(() => { setValidationError(null); setRecordingId(null); }, [setRecordingId, setValidationError]);

  const handleCaptureEvent = useCallback((commandId: string, event: KeyboardEvent): boolean => {
    const chord = normalizeKeyboardEvent(event);
    if (chord === null) return false;
    const validation = validateCustomChord(chord);
    if (!validation.ok) {
      setValidationError({ commandId, message: validation.reason });
      return true;
    }
    setValidationError(null);
    setRecordingId(null);
    const conflicts = actions.findConflicts(commandId, chord);
    if (conflicts.length > 0) {
      const command = entries.find((item) => item.command.id === commandId)?.command;
      setPendingConflict(isDefaultRestoreChord(command, chord)
        ? { kind: 'reset', commandId, conflicts }
        : { kind: 'bind', commandId, chord, conflicts });
      return true;
    }
    setPendingConflict(null);
    actions.bind(commandId, chord);
    return true;
  }, [actions, entries, setPendingConflict, setRecordingId, setValidationError]);

  const groups = groupByCategory(entries);
  const firstCommandId = groups[0]?.[1][0]?.command.id;

  return (
    <SettingsPane category="shortcuts">
      {hasCustomizations && (
        <div className={styles.shortcutsToolbar}>
          <Button label="Reset all" variant="ghost" size="sm" onClick={() => {
            clearTransient(); actions.resetAll(); focusRecorder(firstCommandId);
          }} />
        </div>
      )}
      {groups.map(([category, items]) => (
        <SettingsSection key={category} title={category}>
          <SettingsList>
            {items.map(({ command, effectiveBindings, isCustomized }) => {
              const rowRecording = recordingId === command.id;
              const rowError = validationError?.commandId === command.id ? validationError.message : null;
              const rowErrorId = rowError !== null ? `${baseId}-error-${command.id}` : undefined;
              const rowConflict = pendingConflict?.commandId === command.id ? pendingConflict : null;
              const description = (command.description !== undefined || rowError !== null || rowConflict !== null) ? (
                <span className={styles.shortcutDescriptionStack}>
                  {command.description !== undefined && <span>{command.description}</span>}
                  {rowError !== null && <span id={rowErrorId} className={styles.shortcutInlineError} role="alert">{rowError}</span>}
                  {rowConflict !== null && (
                    <span className={styles.shortcutConflict} role="status">
                      <span className={styles.shortcutConflictText}>
                        {formatConflictMessage(rowConflict, command.defaultBindings, platform)}
                      </span>
                      <span className={styles.shortcutConflictActions}>
                        <Button label="Replace" variant="primary" size="sm" onClick={() => {
                          if (rowConflict.kind === 'bind') actions.bind(rowConflict.commandId, rowConflict.chord, { replaceConflicts: true });
                          else actions.reset(rowConflict.commandId, { replaceConflicts: true });
                          setPendingConflict(null);
                          focusRecorder(command.id);
                        }} />
                        <Button label="Cancel" variant="secondary" size="sm" onClick={() => {
                          setPendingConflict(null); focusRecorder(command.id);
                        }} />
                      </span>
                    </span>
                  )}
                </span>
              ) : undefined;

              return (
                <SettingRow
                  key={command.id}
                  title={command.label}
                  description={description}
                  control={
                    <span className={styles.shortcutControls}>
                      <ShortcutRecorder
                        ariaLabel={`${command.label} shortcut`}
                        displayValue={formatBindingsDisplay(effectiveBindings, platform)}
                        recording={rowRecording}
                        invalid={rowError !== null}
                        describedBy={rowErrorId}
                        buttonRef={(node) => {
                          if (node === null) recorderRefs.current.delete(command.id);
                          else recorderRefs.current.set(command.id, node);
                        }}
                        statusMessage={rowRecording ? `Recording shortcut for ${command.label}. Press a key combination, or Escape to cancel.` : null}
                        onStartRecording={() => { setValidationError(null); setPendingConflict(null); setRecordingId(command.id); }}
                        onCancelRecording={cancelRecording}
                        onCaptureEvent={(event) => handleCaptureEvent(command.id, event)}
                      />
                      {effectiveBindings.length > 0 && (
                        <Button label="Clear" aria-label={`Clear ${command.label} shortcut`} variant="ghost" size="sm"
                          onClick={() => { clearTransient(); actions.unbind(command.id); focusRecorder(command.id); }} />
                      )}
                      {isCustomized && (
                        <Button label="Reset" aria-label={`Reset ${command.label} shortcut`} variant="ghost" size="sm" onClick={() => {
                          clearTransient();
                          const conflicts = actions.findResetConflicts(command.id);
                          if (conflicts.length > 0) { setPendingConflict({ kind: 'reset', commandId: command.id, conflicts }); return; }
                          actions.reset(command.id);
                          focusRecorder(command.id);
                        }} />
                      )}
                    </span>
                  }
                />
              );
            })}
          </SettingsList>
        </SettingsSection>
      ))}
    </SettingsPane>
  );
}
