/** User-initiated browser clipboard write. Use legacy copy only when the async API is absent. */
export async function writeClipboardText(
  text: string,
  { allowLegacyCopy = false }: { allowLegacyCopy?: boolean } = {},
): Promise<void> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (allowLegacyCopy && copyWithDocumentCommand(text)) return;
  throw new Error('Clipboard is unavailable in this browser.');
}

function copyWithDocumentCommand(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const selection = document.getSelection();
  if (selection === null) return false;

  // WebKit needs selected content for the copy command. A range keeps menu focus in place.
  const previousRanges = Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index));
  const source = document.createElement('span');
  source.textContent = text;
  source.style.cssText = 'position: fixed; inset-inline-start: -9999px; user-select: text;';
  document.body.append(source);
  const range = document.createRange();
  range.selectNodeContents(source);

  // Native selection copying can normalize whitespace and include an HTML representation.
  let wroteText = false;
  const onCopy = (event: ClipboardEvent) => {
    if (event.clipboardData === null) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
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
    for (const previousRange of previousRanges) selection.addRange(previousRange);
  }
}
