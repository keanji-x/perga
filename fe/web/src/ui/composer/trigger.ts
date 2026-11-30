import type { ReactNode } from 'react';
import { editorSelection, type ComposerToken } from './editor.ts';

export type ComposerReplacement = Readonly<{ text: string; continueQuery?: boolean }> | ComposerToken;

export type ComposerOption = Readonly<{
  id: string;
  label: string;
  group?: string;
  content?: ReactNode;
  replacement: ComposerReplacement;
}>;

export type ComposerTrigger = Readonly<{
  character: string;
  menuLabel: string;
  search: (query: string) => readonly ComposerOption[] | Promise<readonly ComposerOption[]>;
  cancel?: () => void;
  empty?: ReactNode;
}>;

export function groupOptions<T>(options: readonly T[], groupOf: (option: T) => string | undefined) {
  const groups = new Map<string | undefined, T[]>();
  for (const option of options) {
    const key = groupOf(option);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [option]);
    else group.push(option);
  }
  return groups;
}

export type TriggerQuery = Readonly<{ trigger: ComposerTrigger; text: string; range: Range }>;

export function queryAtCaret(editor: HTMLElement, triggers: readonly ComposerTrigger[]): TriggerQuery | null {
  const caret = editorSelection(editor);
  if (caret === null || !caret.collapsed || caret.startContainer.nodeType !== Node.TEXT_NODE) return null;
  const node = caret.startContainer;
  if (node.parentElement?.closest('[contenteditable="false"]')) return null;
  // A trigger starts a word. Adjacent text nodes can be left by DOM insertion and browser undo.
  const prefix = (node.textContent ?? '').slice(0, caret.startOffset);
  const start = prefix.search(/\S*$/);
  const word = prefix.slice(start);
  const trigger = triggers.find(candidate => word.startsWith(candidate.character));
  if (trigger === undefined) return null;
  if (start === 0 && node.previousSibling?.nodeType === Node.TEXT_NODE && /\S$/.test(node.previousSibling.textContent ?? '')) return null;
  const range = caret.cloneRange();
  range.setStart(node, start);
  return { trigger, text: word.slice(trigger.character.length), range };
}
