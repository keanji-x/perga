import type { RefObject } from 'react';
import { compactRefQuote, type ReportPergaRef } from '../../../../../core/domain/perga-ref.ts';
import { useDomSelectionAction, type SelectionAnchorRect } from '../../../ui/selection-action/public.tsx';

export type PendingReportSelection = Readonly<{
  rect: SelectionAnchorRect;
  ref: ReportPergaRef;
}>;

function closestElement(node: Node | null): Element | null {
  if (node === null) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

/** Uses an entry's quote heading when present, otherwise finds the heading nearest to the selection. */
function findSectionHeading(blockEl: Element, startEl: Element): string | undefined {
  const scoped = startEl.closest('[data-nc-quote-heading]');
  if (scoped !== null && blockEl.contains(scoped)) {
    const heading = scoped.getAttribute('data-nc-quote-heading')?.trim();
    if (heading) return compactRefQuote(heading);
  }

  const headings = [...blockEl.querySelectorAll('h1, h2, h3')];
  for (let i = headings.length - 1; i >= 0; i -= 1) {
    const heading = headings[i];
    if (heading === undefined) continue;
    const relation = heading.compareDocumentPosition(startEl);
    if (heading === startEl || heading.contains(startEl) || (relation & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      const text = heading.textContent?.trim();
      if (text) return compactRefQuote(text, 48);
    }
  }

  const row = blockEl.parentElement;
  let sibling = row?.previousElementSibling ?? null;
  while (sibling !== null) {
    const siblingHeadings = sibling.querySelectorAll('h1, h2, h3');
    const lastHeading = siblingHeadings.item(siblingHeadings.length - 1);
    const text = lastHeading?.textContent?.trim();
    if (text) return compactRefQuote(text, 48);
    sibling = sibling.previousElementSibling;
  }
  return undefined;
}

function readSelectionInReport(stage: HTMLElement): PendingReportSelection | null {
  const selection = window.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return null;
  const quote = compactRefQuote(selection.toString());
  if (quote.length < 2) return null;

  const range = selection.getRangeAt(0);
  const startEl = closestElement(range.startContainer);
  const endEl = closestElement(range.endContainer);
  if (startEl === null || endEl === null) return null;
  if (!stage.contains(startEl) || !stage.contains(endEl)) return null;

  if (startEl.closest('input, textarea, [contenteditable="true"], [data-nc-selection-action]') !== null) {
    return null;
  }

  const blockEl = startEl.closest('[data-nc-report-source-block]');
  if (blockEl === null || !stage.contains(blockEl)) return null;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  const blockId = blockEl.getAttribute('data-nc-report-source-block')?.trim() || undefined;
  const heading = findSectionHeading(blockEl, startEl);
  return {
    rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
    ref: {
      kind: 'report',
      ...(blockId !== undefined ? { blockId } : {}),
      ...(heading !== undefined ? { heading } : {}),
      quote,
    },
  };
}

/** Desktop-only text selection observer for ReportDocument. Completely inactive on compact/touch viewports. */
export function useReportSelectionQuote(
  stageRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  return useDomSelectionAction(stageRef, enabled, readSelectionInReport);
}
