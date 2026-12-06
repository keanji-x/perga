import { useCallback, useEffect, useId, useRef } from 'react';
import {
  formatBindingsDisplay,
  formatChordForDisplay,
  isDefaultRestoreChord,
  normalizeKeyboardEvent,
  validateCustomChord,
  type KeyChord,
  type ResolvedShortcutEntry,
  type ShortcutPlatform,
} from '../../../../core/domain/shortcuts.ts';
import { Button } from '../../ui/button/public.tsx';
import { ShortcutRecorder } from '../../ui/shortcut/public.ts';
import { useState } from '../../ui/state/public.ts';
import { SettingRow, SettingsList, SettingsPane, SettingsSection } from './pane.tsx';
import styles from './settings.module.css';

export type ShortcutsPaneProps = Readonly<{
  entries: readonly ResolvedShortcutEntry[];
  hasCustomizations: boolean;
  platform: ShortcutPlatform;
  findConflicts: (commandId: string, chord: KeyChord) => readonly ResolvedShortcutEntry[];
  findResetConflicts: (commandId: string) => readonly ResolvedShortcutEntry[];
  onBind: (commandId: string, chord: KeyChord, options?: Readonly<{ replaceConflicts?: boolean }>) => void;
  onUnbind: (commandId: string) => void;
  onReset: (commandId: string, options?: Readonly<{ replaceConflicts?: boolean }>) => void;
  onResetAll: () => void;
  onBeginRecording: () => () => void;
}>;

type PendingConflict =
  | Readonly<{ kind: 'bind'; commandId: string; chord: KeyChord; conflicts: readonly ResolvedShortcutEntry[] }>
  | Readonly<{ kind: 'reset'; commandId: string; conflicts: readonly ResolvedShortcutEntry[] }>;

type ValidationError = Readonly<{
  commandId: string;
  message: string;
}>;

function formatConflictMessage(
  conflict: PendingConflict,
  defaultBindings: readonly KeyChord[],
  platform: ShortcutPlatform,
): string {
  const subject = conflict.kind === 'bind'
    ? formatChordForDisplay(conflict.chord, platform)
    : `Default shortcut (${formatBindingsDisplay(defaultBindings, platform) ?? ''})`;
  const expectedDisplay = conflict.kind === 'bind'
    ? subject
    : (formatBindingsDisplay(defaultBindings, platform) ?? '');
  const exactMatch = conflict.conflicts.every(
    (item) => formatBindingsDisplay(item.effectiveBindings, platform) === expectedDisplay,
  );
  if (exactMatch) {
    const names = conflict.conflicts.map((item) => item.command.label).join(', ');
    return `${subject} is already assigned to ${names}.`;
  }
  const details = conflict.conflicts.map((item) => {
    const binding = formatBindingsDisplay(item.effectiveBindings, platform);
    return binding !== null && binding !== expectedDisplay
      ? `${item.command.label} (${binding})`
      : item.command.label;
  }).join(', ');
  return `${subject} conflicts with ${details}.`;
}

function groupEntriesByCategory(
  entries: readonly ResolvedShortcutEntry[],
): ReadonlyArray<Readonly<{ category: string; items: readonly ResolvedShortcutEntry[] }>> {
  const groups: Array<{ category: string; items: ResolvedShortcutEntry[] }> = [];
  for (const entry of entries) {
    let group = groups.find((candidate) => candidate.category === entry.command.category);
    if (group === undefined) {
      group = { category: entry.command.category, items: [] };
      groups.push(group);
    }
    group.items.push(entry);
  }
  return groups;
}

export function ShortcutsPane({
  entries,
  hasCustomizations,
  platform,
  findConflicts,
  findResetConflicts,
  onBind,
  onUnbind,
  onReset,
  onResetAll,
  onBeginRecording,
}: ShortcutsPaneProps) {
  const baseId = useId();
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<ValidationError | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const recorderRefs = useRef(new Map<string, HTMLButtonElement>());

  const isRecording = recordingId !== null;
  useEffect(() => (isRecording ? onBeginRecording() : undefined), [isRecording, onBeginRecording]);

  const focusRecorder = useCallback((commandId: string | undefined) => {
    if (commandId === undefined) return;
    recorderRefs.current.get(commandId)?.focus();
  }, []);

  const startRecording = useCallback((commandId: string) => {
    setValidationError(null);
    setPendingConflict(null);
    setRecordingId(commandId);
  }, [setPendingConflict, setRecordingId, setValidationError]);

  const cancelRecording = useCallback(() => {
    setValidationError(null);
    setRecordingId(null);
  }, [setRecordingId, setValidationError]);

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
    const conflicts = findConflicts(commandId, chord);
    if (conflicts.length > 0) {
      const command = entries.find((item) => item.command.id === commandId)?.command;
      setPendingConflict(
        isDefaultRestoreChord(command, chord)
          ? { kind: 'reset', commandId, conflicts }
          : { kind: 'bind', commandId, chord, conflicts },
      );
      return true;
    }
    setPendingConflict(null);
    onBind(commandId, chord);
    return true;
  }, [entries, findConflicts, onBind, setPendingConflict, setRecordingId, setValidationError]);

  const clearAllTransient = useCallback(() => {
    setRecordingId(null);
    setValidationError(null);
    setPendingConflict(null);
  }, [setPendingConflict, setRecordingId, setValidationError]);

  const groups = groupEntriesByCategory(entries);
  const firstCommandId = groups[0]?.items[0]?.command.id;

  return (
    <SettingsPane category="shortcuts">
      {hasCustomizations && (
        <div className={styles.shortcutsToolbar}>
          <Button
            label="Reset all"
            variant="ghost"
            size="sm"
            onClick={() => {
              clearAllTransient();
              onResetAll();
              focusRecorder(firstCommandId);
            }}
          />
        </div>
      )}
      {groups.map(({ category, items }) => (
        <SettingsSection key={category} title={category}>
          <SettingsList>
            {items.map((entry) => {
              const { command, effectiveBindings, isCustomized } = entry;
              const rowRecording = recordingId === command.id;
              const displayValue = formatBindingsDisplay(effectiveBindings, platform);
              const rowError = validationError?.commandId === command.id ? validationError.message : null;
              const rowErrorId = rowError !== null ? `${baseId}-error-${command.id}` : undefined;
              const rowConflict = pendingConflict?.commandId === command.id ? pendingConflict : null;
              const conflictMessage = rowConflict === null
                ? null
                : formatConflictMessage(rowConflict, command.defaultBindings, platform);

              const description = (command.description !== undefined || rowError !== null || conflictMessage !== null)
                ? (
                  <span className={styles.shortcutDescriptionStack}>
                    {command.description !== undefined && <span>{command.description}</span>}
                    {rowError !== null && (
                      <span id={rowErrorId} className={styles.shortcutInlineError} role="alert">{rowError}</span>
                    )}
                    {rowConflict !== null && conflictMessage !== null && (
                      <span className={styles.shortcutConflict} role="status">
                        <span className={styles.shortcutConflictText}>{conflictMessage}</span>
                        <span className={styles.shortcutConflictActions}>
                          <Button
                            label="Replace"
                            variant="primary"
                            size="sm"
                            onClick={() => {
                              if (rowConflict.kind === 'bind') {
                                onBind(rowConflict.commandId, rowConflict.chord, { replaceConflicts: true });
                              } else {
                                onReset(rowConflict.commandId, { replaceConflicts: true });
                              }
                              setPendingConflict(null);
                              focusRecorder(command.id);
                            }}
                          />
                          <Button
                            label="Cancel"
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              setPendingConflict(null);
                              focusRecorder(command.id);
                            }}
                          />
                        </span>
                      </span>
                    )}
                  </span>
                )
                : undefined;

              return (
                <SettingRow
                  key={command.id}
                  title={command.label}
                  description={description}
                  control={
                    <span className={styles.shortcutControls}>
                      <ShortcutRecorder
                        ariaLabel={`${command.label} shortcut`}
                        displayValue={displayValue}
                        recording={rowRecording}
                        invalid={rowError !== null}
                        describedBy={rowErrorId}
                        buttonRef={(node) => {
                          if (node === null) recorderRefs.current.delete(command.id);
                          else recorderRefs.current.set(command.id, node);
                        }}
                        statusMessage={rowRecording ? `Recording shortcut for ${command.label}. Press a key combination, or Escape to cancel.` : null}
                        onStartRecording={() => startRecording(command.id)}
                        onCancelRecording={cancelRecording}
                        onCaptureEvent={(event) => handleCaptureEvent(command.id, event)}
                      />
                      {effectiveBindings.length > 0 && (
                        <Button
                          label="Clear"
                          aria-label={`Clear ${command.label} shortcut`}
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            clearAllTransient();
                            onUnbind(command.id);
                            focusRecorder(command.id);
                          }}
                        />
                      )}
                      {isCustomized && (
                        <Button
                          label="Reset"
                          aria-label={`Reset ${command.label} shortcut`}
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            clearAllTransient();
                            const resetConflicts = findResetConflicts(command.id);
                            if (resetConflicts.length > 0) {
                              setPendingConflict({ kind: 'reset', commandId: command.id, conflicts: resetConflicts });
                              return;
                            }
                            onReset(command.id);
                            focusRecorder(command.id);
                          }}
                        />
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
