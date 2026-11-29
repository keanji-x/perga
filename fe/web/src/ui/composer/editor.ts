export type ComposerToken = Readonly<{ value: string; label: string }>;

export function readDraft(node: Node): string {
  let text = '';
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      text += child.textContent;
    } else if (child instanceof HTMLElement) {
      const token = child.dataset.ncComposerToken;
      if (token !== undefined) text += token;
      else if (child.tagName === 'BR') {
        // Browsers add a trailing break to keep an empty editing line focusable.
        if (child.nextSibling !== null) text += '\n';
      } else {
        if ((child.tagName === 'DIV' || child.tagName === 'P') && child.previousSibling !== null) text += '\n';
        text += readDraft(child);
      }
    }
  }
  return text;
}

export function editorSelection(editor: HTMLElement): Range | null {
  const selection = editor.ownerDocument.getSelection();
  if (selection === null || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  return editor.contains(range.commonAncestorContainer) ? range : null;
}

export function placeCaret(editor: HTMLElement, range: Range) {
  const selection = editor.ownerDocument.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

export function atEnd(editor: HTMLElement): Range {
  const range = editor.ownerDocument.createRange();
  range.selectNodeContents(editor);
  range.collapse(false);
  return range;
}

export function replaceSelection(editor: HTMLElement, range: Range, node: Node) {
  range.deleteContents();
  range.insertNode(node);
  // Put the caret inside plain text so a category prefix can immediately start another query.
  if (node.nodeType === Node.TEXT_NODE) range.setStart(node, node.textContent?.length ?? 0);
  else range.setStartAfter(node);
  range.collapse(true);
  placeCaret(editor, range);
}
