/** Returns undefined when the browser does not expose its asynchronous clipboard writer. */
export function tryWriteNativeClipboardText(text: string): Promise<void> | undefined {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    return navigator.clipboard.writeText(text);
  }
  return undefined;
}

/** User-initiated browser clipboard write. Use legacy copy only when the async API is absent. */
export async function writeClipboardText(text: string): Promise<void> {
  const nativeWrite = tryWriteNativeClipboardText(text);
  if (nativeWrite !== undefined) return nativeWrite;
  if (!copyWithDocumentCommand(text)) throw new Error('Clipboard is unavailable in this browser.');
}

function copyWithDocumentCommand(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const selection = document.getSelection();
  if (selection === null) return false;

  // WebKit needs a non-collapsing selection even when the copied text is empty or whitespace.
  const previousRanges = Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index));
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  const source = document.createElement('span');
  source.textContent = '\u00a0';
  source.style.cssText = 'position: fixed; inset-block-start: 0; inset-inline-start: -9999px; user-select: text;';
  document.body.append(source);
  const range = document.createRange();
  range.selectNodeContents(source);

  // Native selection copying can normalize whitespace and include an HTML representation.
  let wroteText = false;
  const onCopy = (event: ClipboardEvent) => {
    event.preventDefault();
    if (event.clipboardData === null) return;
    event.clipboardData.setData('text/plain', text);
    wroteText = true;
  };
  document.addEventListener('copy', onCopy);
  try {
    selection.removeAllRanges();
    selection.addRange(range);
    return document.execCommand('copy') && wroteText;
  } finally {
    document.removeEventListener('copy', onCopy);
    source.remove();
    selection.removeAllRanges();
    if (previousRanges.length === 1 && anchorNode !== null && focusNode !== null) {
      selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
    } else {
      for (const previousRange of previousRanges) selection.addRange(previousRange);
    }
  }
}
