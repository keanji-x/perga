import katexReplaceWithTex from 'katex/contrib/copy-tex/katex2tex.ts';
import type { ClipboardEvent } from 'react';
import styles from './markdown.module.css';

function enclosingFormula(node: Node): Element | null {
  return (node instanceof Element ? node : node.parentElement)?.closest('[data-nc-math]') ?? null;
}

export function copySelectedMath(event: ClipboardEvent<HTMLElement>): void {
  if (event.defaultPrevented) return;
  const surface = event.currentTarget;
  const doc = surface.ownerDocument;
  const selection = doc.getSelection();
  if (selection?.rangeCount !== 1 || selection.isCollapsed || surface.querySelector('[data-nc-math]') === null) return;

  const range = selection.getRangeAt(0).cloneRange();
  if (!surface.contains(range.commonAncestorContainer)) return;
  const first = enclosingFormula(range.startContainer);
  const last = enclosingFormula(range.endContainer);
  if (first !== null) range.setStartBefore(first);
  if (last !== null) range.setEndAfter(last);

  const fragment = range.cloneContents();
  if (fragment.querySelector('[data-nc-math]') === null) return;
  const html = doc.createElement('template');
  html.content.append(fragment);
  const richText = html.innerHTML;

  const text = katexReplaceWithTex(html.content, { inline: ['$', '$'], display: ['$$\n', '\n$$'] });
  for (const annotation of text.querySelectorAll('annotation[encoding="application/x-tex"]')) {
    const source = doc.createElement('span');
    source.className = styles.copyFormula;
    source.textContent = annotation.textContent;
    annotation.replaceWith(source);
  }
  // The offscreen text copy should never mount a second media or embedded surface.
  for (const media of text.querySelectorAll('img, audio, video, iframe, object, embed, svg, script, style, link')) media.remove();
  const scratch = doc.createElement('div');
  scratch.className = styles.copyText;
  scratch.inert = true;
  scratch.append(text);
  doc.body.append(scratch);
  try {
    // innerText reads the rendered paragraph, list and line boundaries.
    const plainText = scratch.innerText;
    event.clipboardData.setData('text/html', richText);
    event.clipboardData.setData('text/plain', plainText);
    event.preventDefault();
  } finally {
    scratch.remove();
  }
}
