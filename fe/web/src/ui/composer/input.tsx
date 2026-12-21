import { useEffect, useId, useLayoutEffect, useRef, type ClipboardEvent, type CSSProperties, type KeyboardEvent, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { useState } from '../state/public.ts';
import { isImeKeyEvent } from '../utils/public.ts';
import { atEnd, dropRange, editorSelection, placeCaret, readDraft, replaceSelection, TOKEN_GAP, type ComposerToken } from './editor.ts';
import { PastedText } from './pasted-text.tsx';
import { ComposerSuggestions } from './suggestions.tsx';
import { groupOptions, queryAtCaret, type ComposerOption, type ComposerTrigger, type TriggerQuery } from './trigger.ts';
import styles from './composer.module.css';

const NO_TRIGGERS = Object.freeze([] as ComposerTrigger[]);
const LONG_PASTE_LENGTH = 200;

type Query = Readonly<{ text: string; character: string }>;
type DismissedWord = Readonly<{ character: string; node: Node; offset: number }>;
type Paste = Readonly<{ id: number; host: HTMLElement; spacer: Range; label: string; text: string }>;

function makeToken(document: Document, token: ComposerToken) {
  const chip = document.createElement('span');
  chip.contentEditable = 'false';
  chip.dataset.ncComposerToken = token.value;
  chip.className = styles.token;
  chip.title = token.value;
  return chip;
}

function labeledToken(doc: Document, token: ComposerToken) {
  const chip = makeToken(doc, token);
  const label = doc.createElement('span');
  label.className = styles.tokenLabel;
  label.textContent = token.label;
  chip.append(label);
  return chip;
}

function insertToken(editor: HTMLElement, range: Range, chip: HTMLElement) {
  replaceSelection(editor, range, chip);
  const gap = editor.ownerDocument.createTextNode(TOKEN_GAP);
  chip.after(gap);
  range.setStart(gap, gap.length);
  range.collapse(true);
  placeCaret(editor, range);
  return gap;
}

/** A multiline textbox or editable combobox. Its controlled value always contains the serialized draft. */
export function ComposerInput({
  wrapperRef, className, label, placeholder, maxRows = 8, triggers = NO_TRIGGERS, suggestionSide = 'top',
  value, onChange, onSubmit, onEscape, disabled = false, onFiles,
}: Readonly<{
  wrapperRef?: Ref<HTMLDivElement>;
  className?: string;
  label: string;
  placeholder: string;
  maxRows?: number;
  triggers?: readonly ComposerTrigger[];
  suggestionSide?: 'top' | 'bottom';
  value: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
  onEscape?: () => void;
  disabled?: boolean;
  onFiles?: (files: File[]) => void;
}>) {
  const editor = useRef<HTMLDivElement>(null);
  const transfer = triggers.find(candidate => candidate.transfer)?.transfer;
  const restore = triggers.find(candidate => candidate.restore)?.restore;
  const menuId = useId();
  const composing = useRef(false);
  const pasteSequence = useRef(0);
  const continuedNode = useRef<Text | null>(null);
  const dismissed = useRef<DismissedWord | null>(null);
  const [pastes, setPastes] = useState<readonly Paste[]>([]);
  const [query, setQuery] = useState<Query | null>(null);
  const [answer, setAnswer] = useState<{
    query: Query; trigger: ComposerTrigger; options: readonly ComposerOption[]; failed: boolean;
  } | null>(null);
  const [highlighted, setHighlighted] = useState(0);
  const trigger = disabled ? undefined : triggers.find(candidate => candidate.character === query?.character);
  const open = query !== null && trigger !== undefined;
  const currentAnswer = open && answer?.query === query && answer.trigger === trigger ? answer : undefined;
  const options = currentAnswer?.options;
  const loading = open && currentAnswer === undefined;

  useLayoutEffect(() => {
    const field = editor.current!;
    if (readDraft(field) === value) return;
    dismissed.current = null;
    continuedNode.current = null;
    if (restore) {
      field.replaceChildren(...restore(value).map(part =>
        typeof part === 'string' ? part : labeledToken(field.ownerDocument, part)));
    } else field.textContent = value;
    if (field.ownerDocument.activeElement === field) placeCaret(field, atEnd(field));
    setPastes(previous => previous.length === 0 ? previous : []);
    setQuery(null);
  }, [value, restore]);

  useLayoutEffect(() => { if (disabled) setQuery(null); }, [disabled]);

  useEffect(() => {
    if (query === null || trigger === undefined) return;
    let current = true;
    const publishAnswer = (items: readonly ComposerOption[], failed = false) => {
      if (current) {
        setAnswer({ query, trigger, options: [...groupOptions(items, option => option.group).values()].flat(), failed });
        setHighlighted(0);
      }
    };
    const result = trigger.search(query.text);
    if (result instanceof Promise) void result.then(publishAnswer, () => publishAnswer([], true));
    else publishAnswer(result);
    return () => {
      current = false;
      trigger.cancel?.();
    };
  }, [query, trigger]);

  const isDismissed = (next: TriggerQuery | null) => {
    const previous = dismissed.current;
    if (previous === null) return false;
    if (next !== null && next.trigger.character === previous.character
      && next.range.startContainer === previous.node && next.range.startOffset === previous.offset) return true;
    dismissed.current = null;
    return false;
  };

  const readQuery = (field: HTMLDivElement) => queryAtCaret(field, triggers, continuedNode.current);

  const updateQuery = (field: HTMLDivElement) => {
    const next = readQuery(field);
    if (isDismissed(next)) return;
    const character = next?.trigger.character;
    if (character === query?.character && next?.text === query?.text) return;
    setQuery(next === null ? null : { character: next.trigger.character, text: next.text });
    setHighlighted(0);
  };

  const followCaret = (field: HTMLDivElement) => {
    if (open) updateQuery(field);
    else if (dismissed.current !== null) isDismissed(readQuery(field));
  };

  const publish = (field: HTMLDivElement, search: boolean) => {
    setPastes(previous => previous.every(paste => field.contains(paste.host)) ? previous : previous.filter(paste => field.contains(paste.host)));
    onChange(readDraft(field));
    if (search) updateQuery(field);
    else {
      continuedNode.current = null;
      setQuery(null);
    }
  };

  const pick = (option: ComposerOption) => {
    const field = editor.current!;
    if (!open) return;
    const current = readQuery(field);
    if (current?.trigger !== trigger || current?.text !== query.text) {
      setQuery(null);
      return;
    }
    const replacement = option.replacement;
    if ('text' in replacement) {
      const replacementNode = field.ownerDocument.createTextNode(replacement.text);
      replaceSelection(field, current.range, replacementNode);
      continuedNode.current = replacement.continueQuery === true ? replacementNode : null;
      publish(field, replacement.continueQuery === true);
    } else {
      insertToken(field, current.range, labeledToken(field.ownerDocument, replacement));
      publish(field, false);
    }
  };

  const expandPaste = ({ host, spacer, text }: Paste) => {
    const field = editor.current!;
    field.focus({ preventScroll: true });
    // The live range tracks the inserted character even when the reader types into the same node.
    if (field.contains(spacer.startContainer) && spacer.toString() === TOKEN_GAP) spacer.deleteContents();
    const range = field.ownerDocument.createRange();
    range.selectNode(host);
    replaceSelection(field, range, field.ownerDocument.createTextNode(text));
    publish(field, false);
  };

  const copySelection = (event: ClipboardEvent<HTMLDivElement>, cut = false) => {
    const field = event.currentTarget;
    const range = editorSelection(field);
    if (range === null || range.collapsed) return;
    event.clipboardData.setData('text/plain', readDraft(range.cloneContents()));
    event.preventDefault();
    if (cut && !disabled) {
      range.deleteContents();
      publish(field, false);
    }
  };

  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const field = event.currentTarget;
    if (event.target !== field || event.defaultPrevented) return;
    if (composing.current || isImeKeyEvent(event.nativeEvent)) {
      if (event.key === 'Enter' || event.key === 'Tab' || event.key === 'Escape') event.stopPropagation();
      return;
    }
    if (event.key === 'Escape' && (open || onEscape !== undefined)) {
      event.preventDefault();
      event.stopPropagation();
      if (open) {
        const word = readQuery(field);
        if (word !== null) {
          dismissed.current = { character: word.trigger.character, node: word.range.startContainer, offset: word.range.startOffset };
        }
        continuedNode.current = null;
        setQuery(null);
      } else onEscape?.();
      return;
    }
    if (open && options !== undefined && options.length > 0
      && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      setHighlighted(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
      return;
    }
    if (event.key === 'Backspace' && !disabled) {
      const range = editorSelection(field);
      const gap = range?.startContainer;
      const chip = gap?.previousSibling;
      if (range?.collapsed && range.startOffset === 1 && gap?.textContent === TOKEN_GAP
        && chip instanceof HTMLElement && chip.dataset.ncComposerToken !== undefined) {
        event.preventDefault();
        range.setStartBefore(chip);
        range.deleteContents();
        publish(field, false);
      }
    }
    if (event.key !== 'Enter' && event.key !== 'Tab') return;
    const selected = options?.[highlighted];
    if (loading || selected !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      if (selected !== undefined) pick(selected);
    } else if (event.key === 'Enter' && (!event.shiftKey || disabled)) {
      event.preventDefault();
      event.stopPropagation();
      if (disabled || (open && trigger.requiresSelection?.(query.text) === true)) return;
      setQuery(null);
      onSubmit();
    }
  };

  return <div ref={wrapperRef} className={[styles.field, className].filter(Boolean).join(' ')}>
    <div ref={editor} className={styles.editor}
      style={{ '--nc-composer-max-rows': maxRows } as CSSProperties}
      role={triggers.length === 0 ? 'textbox' : 'combobox'}
      data-nc-composer-editor="" contentEditable={!disabled} suppressContentEditableWarning tabIndex={0}
      enterKeyHint="send" aria-label={label} aria-placeholder={placeholder} aria-disabled={disabled || undefined}
      {...(triggers.length === 0 ? { 'aria-multiline': true } : {
        'aria-expanded': open, 'aria-haspopup': 'listbox',
        'aria-autocomplete': 'list', 'aria-controls': open ? menuId : undefined,
        'aria-activedescendant': options?.[highlighted] === undefined ? undefined : `${menuId}-${highlighted}`,
      })}
      onInput={event => {
        if (!disabled) publish(event.currentTarget, !composing.current && !isImeKeyEvent(event.nativeEvent));
      }}
      onCompositionStart={() => { composing.current = true; setQuery(null); }}
      onCompositionEnd={event => {
        composing.current = false;
        if (!disabled) publish(event.currentTarget, true);
      }}
      onClick={event => followCaret(event.currentTarget)}
      onKeyUp={event => {
        if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') followCaret(event.currentTarget);
      }}
      onSelect={event => {
        if (dismissed.current !== null) isDismissed(readQuery(event.currentTarget));
      }}
      onBlur={() => { dismissed.current = null; continuedNode.current = null; setQuery(null); }}
      onKeyDown={handleKey}
      onPaste={event => {
        event.preventDefault();
        if (disabled) return;
        const field = event.currentTarget;
        const clipboard = event.clipboardData;
        const files = Array.from(clipboard.files);
        if (files.length === 0) {
          for (const item of clipboard.items ?? []) {
            if (item.kind === 'file' && item.type.startsWith('image/')) {
              const file = item.getAsFile();
              if (file !== null) files.push(file);
            }
          }
        }
        if (files.length > 0) onFiles?.(files);
        const text = clipboard.getData('text/plain');
        if (text === '') return;
        const doc = field.ownerDocument;
        const range = editorSelection(field) ?? atEnd(field);
        const token = files.length === 0 && !composing.current ? transfer?.resolve(text) : null;
        if (token) {
          const current = readQuery(field);
          const target = current && transfer && current.trigger.transfer === transfer && transfer.replacesQuery(current.text)
            ? current.range : range;
          insertToken(field, target, labeledToken(doc, token));
        } else if (text.length > LONG_PASTE_LENGTH) {
          const label = `${text.length} chars`;
          const chip = makeToken(doc, { value: text, label });
          const id = ++pasteSequence.current;
          const gap = insertToken(field, range, chip);
          const spacer = doc.createRange();
          spacer.setStart(gap, 0);
          spacer.setEnd(gap, gap.length);
          setPastes(previous => [...previous, { id, host: chip, spacer, label, text }]);
        } else {
          replaceSelection(field, range, doc.createTextNode(text));
        }
        publish(field, false);
      }}
      onCopy={event => copySelection(event)}
      onCut={event => copySelection(event, true)}
      onDragOver={event => {
        if (disabled) return;
        if (event.dataTransfer.types.includes('Files')) {
          if (onFiles) event.preventDefault();
        } else if (transfer && !composing.current && event.dataTransfer.types.includes(transfer.type)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          event.currentTarget.dataset.dropTarget = '';
        }
      }}
      onDragLeave={event => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        delete event.currentTarget.dataset.dropTarget;
      }}
      onDrop={event => {
        const field = event.currentTarget;
        delete field.dataset.dropTarget;
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          if (!disabled) onFiles?.(Array.from(event.dataTransfer.files));
          return;
        }
        if (!transfer || !event.dataTransfer.types.includes(transfer.type)) return;
        event.preventDefault();
        if (disabled || composing.current) return;
        const token = transfer.resolve(event.dataTransfer.getData(transfer.type));
        if (!token) return;
        const range = dropRange(field, event.clientX, event.clientY);
        field.focus({ preventScroll: true });
        insertToken(field, range, labeledToken(field.ownerDocument, token));
        publish(field, false);
      }}
    />
    {pastes.map(paste => createPortal(
      <PastedText label={paste.label} text={paste.text} disabled={disabled} expand={() => expandPaste(paste)} />,
      paste.host, String(paste.id),
    ))}
    {value === '' && <span aria-hidden="true" className={styles.placeholder}>{placeholder}</span>}
    {open && <ComposerSuggestions side={suggestionSide} editor={editor} id={menuId} label={trigger.menuLabel}
      options={options ?? []} highlighted={highlighted} onHighlight={setHighlighted} onPick={pick} onDismiss={() => setQuery(null)}>
      {loading ? <div className={styles.optionHeading} role="status">Searching…</div>
        : options?.length === 0 ? <div data-nc-empty-state="">
          {(currentAnswer?.failed ? trigger.error : undefined) ?? trigger.empty ?? <div className={styles.optionHeading}>No results</div>}
        </div> : null}
    </ComposerSuggestions>}
  </div>;
}
