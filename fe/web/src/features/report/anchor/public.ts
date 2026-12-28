export const ARRIVAL_ATTRIBUTE = 'data-nc-arrived';
type ArrivalElement = HTMLElement & { __pergaReportArrivalRun?: number };

function nearestScrollContainer(element: HTMLElement, root: Document, requireOverflow = true): HTMLElement | null {
  const view = root.defaultView;
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    const overflow = view?.getComputedStyle(parent).overflowY ?? '';
    if (/(auto|scroll|overlay)/.test(overflow) && (!requireOverflow || parent.scrollHeight > parent.clientHeight)) {
      return parent;
    }
  }
  return null;
}

function scrollBounds(element: HTMLElement, root: Document): Readonly<{ top: number; bottom: number }> {
  const scroller = nearestScrollContainer(element, root);
  if (scroller !== null) {
    const box = scroller.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom };
  }
  return { top: 0, bottom: root.defaultView?.innerHeight ?? Number.POSITIVE_INFINITY };
}

function markAfterSmoothScroll(element: ArrivalElement, root: Document, run: number): void {
  const view = root.defaultView;
  let lastTop: number | null = null;
  let stableFrames = 0;
  let finished = false;
  const finish = () => {
    if (finished || element.__pergaReportArrivalRun !== run) return;
    finished = true;
    view?.clearTimeout(fallback);
    element.setAttribute(ARRIVAL_ATTRIBUTE, '');
  };
  const fallback = view?.setTimeout(finish, 2_500);
  const sample = () => {
    if (finished || element.__pergaReportArrivalRun !== run) return;
    const box = element.getBoundingClientRect();
    const bounds = scrollBounds(element, root);
    const visible = box.bottom > bounds.top && box.top < bounds.bottom;
    stableFrames = visible && lastTop !== null && Math.abs(box.top - lastTop) < 0.5
      ? stableFrames + 1
      : 0;
    lastTop = box.top;
    if (stableFrames >= 3) finish();
    else requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}

function findAnchorElement(anchorId: string, root: Document | Element): ArrivalElement | null {
  if (root instanceof Document) return root.getElementById(anchorId);
  for (const candidate of root.querySelectorAll<ArrivalElement>('[id]')) {
    if (candidate.id === anchorId) return candidate;
  }
  return null;
}

export function revealReportAnchor(
  anchorId: string,
  root: Document | Element = document,
  behavior: ScrollBehavior = 'auto',
): void {
  const ownerDocument = root instanceof Document ? root : root.ownerDocument;
  const element = findAnchorElement(anchorId, root);
  if (element === null) return;

  // A reader-supplied fragment must not unfold details outside a report.
  const inReport = element.closest('[data-nc-report]') !== null;
  if (inReport) {
    for (const details of element.querySelectorAll<HTMLDetailsElement>('details:not([data-nc-preserve-collapsed])')) details.open = true;
  }
  for (
    let ancestor = inReport ? element.closest('details') : null;
    ancestor !== null;
    ancestor = ancestor.parentElement?.closest('details') ?? null
  ) {
    ancestor.open = true;
  }

  const reducedMotion = ownerDocument.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches ?? false;
  const effectiveBehavior = reducedMotion ? 'auto' : behavior;
  const run = (element.__pergaReportArrivalRun ?? 0) + 1;
  element.__pergaReportArrivalRun = run;
  element.removeAttribute(ARRIVAL_ATTRIBUTE);
  if (root instanceof Element) {
    const scroller = nearestScrollContainer(element, ownerDocument, false);
    if (scroller !== null && scroller.scrollHeight > scroller.clientHeight && typeof scroller.scrollTo === 'function') {
      const scrollMarginTop = Number.parseFloat(ownerDocument.defaultView?.getComputedStyle(element).scrollMarginTop ?? '0') || 0;
      const targetTop = scroller.scrollTop
        + (element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop)
        - scrollMarginTop;
      scroller.scrollTo({ top: Math.max(0, targetTop), behavior: effectiveBehavior });
    }
  } else {
    element.scrollIntoView({ block: 'start', behavior: effectiveBehavior });
  }
  if (effectiveBehavior === 'smooth') {
    markAfterSmoothScroll(element, ownerDocument, run);
    return;
  }
  requestAnimationFrame(() => {
    if (element.__pergaReportArrivalRun === run) element.setAttribute(ARRIVAL_ATTRIBUTE, '');
  });
}
