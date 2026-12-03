import { useEffect } from 'react';

const MATH_SELECTOR = '[data-nc-math]';

function elementOf(node: EventTarget | null): Element | null {
  if (node instanceof Element) return node;
  return node instanceof Node ? node.parentElement : null;
}

function enclosingMath(node: Node): HTMLElement | null {
  return elementOf(node)?.closest<HTMLElement>(MATH_SELECTOR) ?? null;
}

function hasSelectedText(doc: Document, startNode: Node, startOffset: number, endNode: Node, endOffset: number): boolean {
  const probe = doc.createRange();
  probe.setStart(startNode, startOffset);
  probe.setEnd(endNode, endOffset);
  return probe.toString().length > 0;
}

function formatTex(tex: string, display: boolean): string {
  let maxDollars = 0;
  for (const match of tex.matchAll(/\$+/g)) maxDollars = Math.max(maxDollars, match[0].length);
  if (display) {
    const fence = '$'.repeat(Math.max(2, maxDollars + 1));
    return `${fence}\n${tex}\n${fence}`;
  }
  const needsDouble = maxDollars > 0 || /^\s|\s$|\n/.test(tex);
  const fence = '$'.repeat(needsDouble ? Math.max(2, maxDollars + 1) : 1);
  const body = /^\$|\$$/.test(tex) ? ` ${tex} ` : tex;
  return `${fence}${body}${fence}`;
}

function handleMathCopy(doc: Document, event: ClipboardEvent): void {
  if (event.defaultPrevented || !event.clipboardData || !doc.body) return;
  if (elementOf(event.target)?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;

  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;

  const range = selection.getRangeAt(0).cloneRange();
  const start = enclosingMath(range.startContainer);
  const end = enclosingMath(range.endContainer);
  const scope = elementOf(range.commonAncestorContainer);
  if (!start && !end && !scope?.querySelector(MATH_SELECTOR)) return;

  if (start && start === end) {
    range.setStartBefore(start);
    range.setEndAfter(end);
  } else {
    if (start) {
      if (hasSelectedText(doc, range.startContainer, range.startOffset, start, start.childNodes.length)) {
        range.setStartBefore(start);
      } else {
        range.setStartAfter(start);
      }
    }
    if (end) {
      if (hasSelectedText(doc, end, 0, range.endContainer, range.endOffset)) {
        range.setEndAfter(end);
      } else {
        range.setEndBefore(end);
      }
    }
  }

  const fragment = range.cloneContents();
  const formulas = fragment.querySelectorAll<HTMLElement>(MATH_SELECTOR);
  if (formulas.length === 0) return;

  const styled: HTMLElement[] = [];
  let replaced = false;
  for (const formula of formulas) {
    const tex = formula.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
    if (tex == null) continue;
    const display = formula.dataset.ncMath === 'display';
    const formatted = formatTex(tex, display);
    if (display || formatted.includes('\n')) {
      const node = doc.createElement(display ? 'div' : 'span');
      node.style.whiteSpace = 'pre-wrap';
      node.textContent = formatted;
      formula.replaceWith(node);
      styled.push(node);
    } else {
      formula.replaceWith(doc.createTextNode(formatted));
    }
    replaced = true;
  }
  if (!replaced) return;

  const container = doc.createElement('div');
  container.style.cssText = 'position:fixed;top:0;left:-10000px;pointer-events:none';
  container.append(fragment);
  doc.body.append(container);
  try {
    event.clipboardData.setData('text/plain', container.innerText);
    for (const node of styled) node.removeAttribute('style');
    event.clipboardData.setData('text/html', container.innerHTML);
    event.preventDefault();
  } finally {
    container.remove();
  }
}

/** Replace rendered KaTeX formulas in copied selections with editable TeX. */
export function installMathCopy(doc: Document): () => void {
  const onCopy = (event: ClipboardEvent) => { handleMathCopy(doc, event); };
  doc.addEventListener('copy', onCopy);
  return () => { doc.removeEventListener('copy', onCopy); };
}

export function MathCopy(): null {
  useEffect(() => installMathCopy(document), []);
  return null;
}
