import { isImeKeyEvent } from '../utils/public.ts';
// The one click-or-F2-to-rename title. Committing with Enter fires keyup on the restored title element, which browsers turn into a `click` that would reopen the editor; the suppressor guards that.

import { useCallback, useLayoutEffect, useRef, type ReactNode } from 'react';

import { useState } from '../state/public.ts';
import { OperationFeedback, useOperationFeedback, type FailureReading } from '../operation-feedback/public.tsx';
import styles from './editable-title.module.css';

export type EditableTitleProps = Readonly<{
  /** The stored name, verbatim — the edit carrier. Read mode shows `placeholder` for a blank name; the box opens blank. */
  value: string;
  /** What read mode shows while `value` is blank — display only; it never seeds the draft. */
  placeholder?: string;
  /** `'cancel'` (default) writes nothing for an empty commit; `'clear'` writes the empty name, which is how a track hands naming back to the planner agent. */
  emptyCommit?: 'cancel' | 'clear';
  onCommit: (next: string) => void | Promise<void>;
  /** What a failed commit says, from the owner's failure table; the editor stays open on it. */
  readCommitFailure: FailureReading;
  editLabel: string;
  inputLabel: string;
  /** Visible read-mode text; the stored value still owns the edit draft. */
  displayContent?: ReactNode;
  className?: string;
  /** Marks this as the route's single page-title element. No `tabIndex={-1}`: taking a rename control out of the Tab order would delete the keyboard path to renaming. */
  isPageTitle?: boolean;
  titleRef?: React.RefObject<HTMLElement | null>;
  /** Optional visible alternatives to Escape and Enter, inside the same blur boundary. */
  editActions?: (controls: Readonly<{ cancel: () => void; save: () => void; pending: boolean }>) => ReactNode;
  /** Custom read mode, with the same rename and post-commit click guard. */
  readView?: (controls: Readonly<{
    beginEditing: () => void;
    titleRef: (node: HTMLElement | null) => void;
    isPageTitle?: boolean;
  }>) => ReactNode;
}>;

/** How long after an Enter commit a synthesized click is ignored. */
const CLICK_SUPPRESS_MS = 300;

function fitTitle(field: HTMLTextAreaElement) {
  const top = field.scrollTop;
  field.style.blockSize = 'auto';
  field.style.blockSize = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`;
  field.scrollTop = top;
}

export function EditableTitle({
  value, placeholder, emptyCommit = 'cancel', onCommit, readCommitFailure, editLabel, inputLabel,
  className, isPageTitle, titleRef, readView, editActions, displayContent,
}: EditableTitleProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const localTitleRef = useRef<HTMLElement | null>(null);
  const suppressClickUntil = useRef(0);
  // Blur or Escape can arrive before React paints the pending controls.
  const committing = useRef(false);
  const [pending, setPending] = useState(false);
  const feedback = useOperationFeedback();
  const restoreTitleFocus = useCallback(() => requestAnimationFrame(() => localTitleRef.current?.focus({ preventScroll: true })), []);

  useLayoutEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    field.select();
    if ('fieldSizing' in field.style) return;

    // Observe only column changes. Writing a height during resize delivery
    // would resize the observed field again.
    let width = field.clientWidth;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (width === field.clientWidth) return;
      width = field.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fitTitle(field));
    });
    observer.observe(field);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [editing]);

  useLayoutEffect(() => {
    const field = inputRef.current;
    if (field && !('fieldSizing' in field.style)) fitTitle(field);
  }, [editing, draft, className]);

  const begin = useCallback(() => {
    if (Date.now() < suppressClickUntil.current) return;
    /* A fresh edit starts from the stored name, so the failure of an edit that was left or cancelled is not its. */
    feedback.clear();
    setDraft(value);
    setEditing(true);
  }, [feedback, value]);

  const commit = useCallback((restoreFocus: boolean) => {
    if (committing.current) return;
    const next = draft.trim();
    if (restoreFocus) suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS;
    /* `next === value` is arithmetic, not policy: it holds under `'clear'` too, so an already-blank title committed blank writes nothing. */
    if (next === value || (next === '' && emptyCommit === 'cancel')) {
      setEditing(false);
      if (restoreFocus) restoreTitleFocus();
      return;
    }
    committing.current = true;
    setPending(true);
    void feedback.run(Promise.resolve().then(() => onCommit(next)), readCommitFailure).then((saved) => {
      if (saved) {
        setEditing(false);
        if (restoreFocus && inputRef.current?.parentElement?.contains(document.activeElement)) restoreTitleFocus();
      }
    }).finally(() => {
      committing.current = false;
      setPending(false);
    });
  }, [draft, emptyCommit, feedback, onCommit, readCommitFailure, restoreTitleFocus, value]);

  const cancel = () => {
    if (committing.current) return;
    setEditing(false);
    restoreTitleFocus();
  };

  const attachTitle = (node: HTMLElement | null) => {
    localTitleRef.current = node;
    if (titleRef) titleRef.current = node;
  };

  if (!editing) {
    if (readView !== undefined) return <span data-nc-title-read-view="" onClickCapture={(event) => {
      // Enter's trailing synthesized click must not activate custom read controls either.
      if (Date.now() < suppressClickUntil.current) { event.preventDefault(); event.stopPropagation(); }
    }}>{readView({ beginEditing: begin, titleRef: attachTitle, isPageTitle })}</span>;
    return (
      <button
        ref={attachTitle}
        type="button"
        data-nc-role="row"
        data-nc-page-title={isPageTitle ? '' : undefined}
        className={`${styles.title} ${className ?? ''}`}
        aria-label={editLabel}
        onClick={begin}
        onKeyDown={(event) => {
          if (event.key === 'F2') { event.preventDefault(); begin(); }
        }}
      >
        {displayContent ?? (value.trim() === '' && placeholder !== undefined ? placeholder : value)}
      </button>
    );
  }

  /* The input and its failure are one focus boundary: moving into the failure's controls (Dismiss) is not leaving the
     editor, so it neither commits nor closes it, and Escape there cancels as it does in the input. A press there keeps
     focus in the input, which also covers browsers whose buttons take no focus on click; leaving the boundary is what
     blurs the editor. When dismissed from the keyboard, the banner restores focus to the input. */
  return (
    <span
      className={styles.editing}
      /* No semantics of its own: the input and the alert inside keep theirs. */
      role="presentation"
      onMouseDown={(event) => { if (event.target !== inputRef.current) event.preventDefault(); }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (feedback.error === null) commit(false);
      }}
      /* Escape anywhere in the boundary (the input, or Dismiss after a Tab) cancels the edit. */
      onKeyDown={(event) => {
        if (isImeKeyEvent(event.nativeEvent) || event.key !== 'Escape') return;
        event.preventDefault(); event.stopPropagation(); cancel();
      }}
    >
      {editActions?.({ cancel, save: () => commit(true), pending })}
      <textarea
        ref={inputRef}
        rows={1}
        enterKeyHint="done"
        className={`${styles.input} ${className ?? ''}`}
        aria-label={inputLabel}
        value={draft}
        readOnly={pending}
        onChange={(event) => setDraft(event.target.value.replace(/\n+/g, ' '))}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !isImeKeyEvent(event.nativeEvent)) { event.preventDefault(); commit(true); }
        }}
      />
      <OperationFeedback feedback={feedback} />
    </span>
  );
}
