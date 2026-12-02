import { useEffect, useMemo, useRef } from 'react';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, keymap, lineNumbers } from '@codemirror/view';
import { standardKeymap } from '@codemirror/commands';
import { githubDark, githubLight } from '@uiw/codemirror-theme-github';
import { CopyCodeButton } from './copy-button.tsx';
import { isSelectionModifyingKey } from '../selection-action/public.tsx';
import { useState } from '../state/public.ts';
import { useCodeLanguage } from './use-language.ts';
import type { ReadOnlyCodeProps, ReadOnlyCodeSelection } from './types.ts';
import styles from './code.module.css';

const noHighlights = Object.freeze([] as const);

function readCodeMirrorSelection(view: EditorView): ReadOnlyCodeSelection | null {
  const main = view.state.selection.main;
  if (main.empty) return null;
  const text = view.state.doc.sliceString(main.from, main.to);
  if (text.trim().length < 2) return null;

  const line = view.state.doc.lineAt(main.from).number;
  const endPos = main.to > main.from && view.state.doc.lineAt(main.to).from === main.to
    ? main.to - 1
    : main.to;
  const endLine = view.state.doc.lineAt(endPos).number;

  let rect: Readonly<{ left: number; top: number; right: number; bottom: number }> | null = null;
  const domSelection = window.getSelection();
  if (domSelection !== null && !domSelection.isCollapsed && domSelection.rangeCount > 0) {
    const range = domSelection.getRangeAt(0);
    const startNode = range.startContainer;
    if (view.contentDOM.contains(startNode)) {
      const domRect = range.getBoundingClientRect();
      if (domRect.width > 0 || domRect.height > 0) {
        rect = { left: domRect.left, top: domRect.top, right: domRect.right, bottom: domRect.bottom };
      }
    }
  }
  if (rect === null) {
    const startCoords = view.coordsAtPos(main.from);
    const endCoords = view.coordsAtPos(main.to);
    if (startCoords === null && endCoords === null) return null;
    const first = startCoords ?? endCoords!;
    const last = endCoords ?? startCoords!;
    rect = {
      left: Math.min(first.left, last.left),
      top: Math.min(first.top, last.top),
      right: Math.max(first.right, last.right),
      bottom: Math.max(first.bottom, last.bottom),
    };
  }

  return {
    line,
    endLine,
    text,
    rect,
    clear: () => {
      if (view.dom.isConnected) {
        view.dispatch({ selection: { anchor: view.state.selection.main.head } });
      }
      window.getSelection()?.removeAllRanges();
    },
  };
}

export function ReadOnlyPane({ text, source, theme, highlightLines, highlightRequest, wrapLines = false, scrollHighlight = true, onSelectionChange }: ReadOnlyCodeProps) {
  const parent = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const initialTextRef = useRef(text);
  const sourceRef = useRef({ kind: source.kind, value: source.value });
  const [configuration] = useState(() => new Compartment());
  const [highlights] = useState(() => new Compartment());
  const startLine = highlightLines?.start;
  const endLine = highlightLines?.end;
  const { support, status, label } = useCodeLanguage(source, text);
  const paneTheme = useMemo(() => Prec.highest(EditorView.theme({
    '&': { fontSize: 'inherit', backgroundColor: 'transparent', color: 'var(--text)' },
    '.cm-scroller': { overflow: 'auto', maxHeight: 'var(--read-only-code-max-height, 24rem)', fontFamily: 'var(--font-code)' },
    '.cm-nc-highlight-line': { backgroundColor: 'var(--accent-soft)' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--text-3)', border: 'none' },
    '.cm-content': { padding: 'var(--space-3) 0' },
    '&.cm-focused': { outline: '2px solid var(--accent)', outlineOffset: '-2px' },
  })), []);
  const extensions = useMemo(() => [
    EditorState.readOnly.of(true),
    EditorView.contentAttributes.of({ 'aria-label': 'Code', 'aria-readonly': 'true', tabindex: '0' }),
    lineNumbers(), keymap.of(standardKeymap),
    theme === 'light' ? githubLight : githubDark,
    paneTheme,
    ...(wrapLines ? [EditorView.lineWrapping] : []),
    ...(support === null ? [] : [support]),
  ], [paneTheme, support, theme, wrapLines]);
  const initialExtensionsRef = useRef(extensions);
  const appliedExtensionsRef = useRef<typeof extensions | null>(null);
  useEffect(() => {
    if (parent.current === null) return;
    const initialExtensions = initialExtensionsRef.current;
    const view = new EditorView({
      parent: parent.current,
      state: EditorState.create({
        doc: initialTextRef.current,
        extensions: [
          configuration.of(initialExtensions),
          highlights.of(noHighlights),
          EditorView.updateListener.of((update) => {
            if (update.selectionSet && update.state.selection.main.empty) {
              onSelectionChangeRef.current?.(null);
            }
          }),
        ],
      }),
    });
    appliedExtensionsRef.current = initialExtensions;
    view.scrollDOM.dataset.ncCodeScroller = 'measuring';
    viewRef.current = view;
    const emitSelection = () => {
      if (onSelectionChangeRef.current === undefined) return;
      onSelectionChangeRef.current(readCodeMirrorSelection(view));
    };
    const onMouseUp = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-nc-selection-action]') !== null) return;
      if (onSelectionChangeRef.current === undefined) return;
      // Only emit when the selection lives inside this editor's content, never toolbar/gutters.
      const domSelection = window.getSelection();
      if (domSelection !== null && !domSelection.isCollapsed && domSelection.rangeCount > 0) {
        const range = domSelection.getRangeAt(0);
        if (!view.contentDOM.contains(range.startContainer) || !view.contentDOM.contains(range.endContainer)) {
          onSelectionChangeRef.current(null);
          return;
        }
      }
      emitSelection();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!isSelectionModifyingKey(event)) return;
      emitSelection();
    };
    const onScroll = () => {
      onSelectionChangeRef.current?.(null);
    };
    document.addEventListener('mouseup', onMouseUp);
    view.contentDOM.addEventListener('keyup', onKeyUp);
    document.addEventListener('scroll', onScroll, true);
    view.requestMeasure({
      read: () => undefined,
      write(_measured, measuredView) {
        if (viewRef.current === measuredView) measuredView.scrollDOM.dataset.ncCodeScroller = '';
      },
    });
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      view.contentDOM.removeEventListener('keyup', onKeyUp);
      document.removeEventListener('scroll', onScroll, true);
      onSelectionChangeRef.current?.(null);
      viewRef.current = null;
      appliedExtensionsRef.current = null;
      view.destroy();
    };
  }, [configuration, highlights]);
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || appliedExtensionsRef.current === extensions) return;
    appliedExtensionsRef.current = extensions;
    view.dispatch({ effects: configuration.reconfigure(extensions) });
  }, [configuration, extensions]);
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || view.state.doc.toString() === text) return;
    const top = view.scrollDOM.scrollTop;
    const left = view.scrollDOM.scrollLeft;
    const selection = view.state.selection.main;
    const document = view.state.toText(text);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: document },
      selection: { anchor: Math.min(selection.anchor, document.length), head: Math.min(selection.head, document.length) } });
    view.scrollDOM.scrollTop = top;
    view.scrollDOM.scrollLeft = left;
    // Capture against the new document so the next measurement preserves these
    // pixels rather than mapping the old viewport through a full replacement.
    view.dispatch({ effects: view.scrollSnapshot() });
  }, [text]);
  useEffect(() => {
    const view = viewRef.current;
    const previous = sourceRef.current;
    sourceRef.current = { kind: source.kind, value: source.value };
    if (view === null || (previous.kind === source.kind && previous.value === source.value)) return;
    view.dispatch({ selection: { anchor: 0 } });
    view.scrollDOM.scrollTop = 0;
    view.scrollDOM.scrollLeft = 0;
    view.dispatch({ effects: view.scrollSnapshot() });
  }, [source.kind, source.value]);
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (startLine === undefined || endLine === undefined || !Number.isSafeInteger(startLine)
      || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine || startLine > view.state.doc.lines) {
      if (highlights.get(view.state) !== noHighlights) view.dispatch({ effects: highlights.reconfigure(noHighlights) });
      return;
    }
    const mark = Decoration.line({ class: 'cm-nc-highlight-line', attributes: { 'data-nc-code-highlight-line': '' } });
    // The editor can virtualize a large range; decorate only the currently drawn lines.
    const decorations = (editor: EditorView) => Decoration.set(editor.viewportLineBlocks.flatMap(block => {
      const line = editor.state.doc.lineAt(block.from);
      return line.number >= startLine && line.number <= endLine ? [mark.range(line.from)] : [];
    }));
    const extension = ViewPlugin.define(editor => ({
      marks: decorations(editor),
      update(update) {
        if (update.docChanged || update.viewportChanged) this.marks = decorations(update.view);
      },
    }), { decorations: plugin => plugin.marks });
    view.dispatch({ effects: [
      highlights.reconfigure(extension),
      ...(scrollHighlight ? [EditorView.scrollIntoView(view.state.doc.line(startLine).from, { y: 'center' })] : []),
    ] });
  }, [highlights, startLine, endLine, highlightRequest, scrollHighlight, text, source.kind, source.value]);
  return <div className={styles.code} data-nc-code-status={status}>
    <div className={styles.toolbar}>
      <span>{label}</span>
      <CopyCodeButton text={text} />
    </div>
    <div ref={parent} />
  </div>;
}
