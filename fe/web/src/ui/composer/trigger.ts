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
  /** Resolve a whole paste or a custom drag payload in the current scope. */
  transfer?: Readonly<{
    type: string;
    resolve: (text: string) => ComposerToken | null;
    replacesQuery: (query: string) => boolean;
  }>;
  /** Recover inline tokens when an external draft replaces the editor contents. */
  restore?: (text: string) => readonly (string | ComposerToken)[];
  /** Start of a query spanning multiple words, or -1 to use the ordinary word rule. */
  queryStart?: (prefix: string, continued: boolean) => number;
  /** Keep Enter inside an active query until it matches a choice or the menu is dismissed. */
  requiresSelection?: (query: string) => boolean;
  search: (query: string) => readonly ComposerOption[] | Promise<readonly ComposerOption[]>;
  cancel?: () => void;
  empty?: ReactNode;
  error?: ReactNode;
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

export function queryAtCaret(editor: HTMLElement, triggers: readonly ComposerTrigger[], continuedNode?: Text | null): TriggerQuery | null {
  const caret = editorSelection(editor);
  if (caret === null || !caret.collapsed || caret.startContainer.nodeType !== Node.TEXT_NODE) return null;
  const node = caret.startContainer;
  if (node.parentElement?.closest('[contenteditable="false"]')) return null;
  // A trigger starts a word. Adjacent text nodes can be left by DOM insertion and browser undo.
  const prefix = (node.textContent ?? '').slice(0, caret.startOffset);
  let start = prefix.search(/\S*$/);
  let trigger = triggers.find(candidate => prefix.startsWith(candidate.character, start));
  for (const candidate of triggers) {
    const extended = candidate.queryStart?.(prefix, node === continuedNode) ?? -1;
    if (extended < 0) continue;
    start = extended;
    trigger = candidate;
    break;
  }
  if (trigger === undefined) return null;
  if (start === 0 && node.previousSibling?.nodeType === Node.TEXT_NODE && /\S$/.test(node.previousSibling.textContent ?? '')) return null;
  const range = caret.cloneRange();
  range.setStart(node, start);
  return { trigger, text: prefix.slice(start + trigger.character.length), range };
}
