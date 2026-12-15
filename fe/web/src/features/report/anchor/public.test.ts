// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ARRIVAL_ATTRIBUTE, revealReportAnchor } from './public.ts';

beforeEach(() => {
  document.body.innerHTML = '<article data-nc-report=""><div id="b-1">one</div><div id="b-2">two</div></article>';
  // jsdom implements neither, and both are called on every arrival.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('revealReportAnchor', () => {
  it('scrolls the block into view and marks it for the one-shot highlight', () => {
    const scrollIntoView = vi.spyOn(
      document.getElementById('b-2') as HTMLElement, 'scrollIntoView',
    );
    revealReportAnchor('b-2');
    const target = document.getElementById('b-2');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' });
    expect(target?.hasAttribute(ARRIVAL_ATTRIBUTE)).toBe(true);
    expect(document.getElementById('b-1')?.hasAttribute(ARRIVAL_ATTRIBUTE)).toBe(false);
  });

  it('honours a smooth outline transition request', () => {
    const target = document.getElementById('b-2') as HTMLElement;
    const scrollIntoView = vi.spyOn(target, 'scrollIntoView');
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));
    revealReportAnchor('b-2', document, 'smooth');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
  });

  it('downgrades a smooth transition when the reader reduces motion', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    const target = document.getElementById('b-2') as HTMLElement;
    const scrollIntoView = vi.spyOn(target, 'scrollIntoView');
    revealReportAnchor('b-2', document, 'smooth');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' });
  });

  it('does nothing at all for an anchor that is not on the page', () => {
    expect(() => revealReportAnchor('b-gone')).not.toThrow();
  });

  /* `document/public.tsx` puts the block id on the `div` around the block, so the `<details>` is a descendant of the target; an anchor nested inside a fold is the other way round. */
  it('unfolds a disclosure inside the block it lands on', () => {
    document.body.innerHTML = '<article data-nc-report=""><div id="b-3"><details><summary>Task</summary>detail</details></div></article>';
    revealReportAnchor('b-3');
    expect(document.querySelector('details')?.open).toBe(true);
  });

  it('unfolds the disclosures the anchor is nested inside', () => {
    document.body.innerHTML =
      '<article data-nc-report=""><details id="outer"><summary>Outer</summary>'
      + '<details id="inner"><summary>Inner</summary><span id="b-4">deep</span></details>'
      + '</details></article>';
    revealReportAnchor('b-4');
    expect(document.getElementById('inner')).toHaveProperty('open', true);
    expect(document.getElementById('outer')).toHaveProperty('open', true);
  });

  it('keeps opted-out descendants collapsed while opening them for a nested target', () => {
    document.body.innerHTML =
      '<article data-nc-report=""><div id="b-notes">'
      + '<details id="topic" data-nc-preserve-collapsed=""><summary>Topic</summary><span id="note">Body</span></details>'
      + '<details id="ordinary"><summary>Ordinary</summary>Body</details>'
      + '</div></article>';
    revealReportAnchor('b-notes');
    expect(document.getElementById('topic')).toHaveProperty('open', false);
    expect(document.getElementById('ordinary')).toHaveProperty('open', true);
    revealReportAnchor('note');
    expect(document.getElementById('topic')).toHaveProperty('open', true);
  });

  it('leaves an already-open disclosure open, and never folds one', () => {
    document.body.innerHTML = '<article data-nc-report=""><div id="b-5"><details open><summary>Task</summary>detail</details></div></article>';
    revealReportAnchor('b-5');
    expect(document.querySelector('details')?.open).toBe(true);
  });

  /* The browser measures where to land while the content is still collapsed, so the unfold has to happen first. */
  it('unfolds before it measures where to scroll', () => {
    document.body.innerHTML =
      '<article data-nc-report=""><div id="b-6"><details><summary>Task</summary>detail</details></div></article>';
    const order: string[] = [];
    const details = document.querySelector('details')!;
    const target = document.getElementById('b-6')!;
    /* `open` is a property with a setter on the prototype; recording through it catches the write wherever it happens. */
    const descriptor = Object.getOwnPropertyDescriptor(HTMLDetailsElement.prototype, 'open')!;
    Object.defineProperty(details, 'open', {
      configurable: true,
      get: (): boolean => descriptor.get!.call(details) as boolean,
      set: (value: boolean) => { order.push('open'); descriptor.set!.call(details, value); },
    });
    target.scrollIntoView = () => { order.push('scroll'); };

    revealReportAnchor('b-6');

    expect(order).toEqual(['open', 'scroll']);
  });

  /* `#root` resolves to the application's own root element, so an unscoped descendant walk would open every `<details>` on the page. */
  it('does not unfold anything when the anchor is not inside a report', () => {
    document.body.innerHTML =
      '<div id="root"><article data-nc-report=""><details><summary>Task</summary>d</details></article></div>';
    revealReportAnchor('root');
    expect(document.querySelector('details')?.open).toBe(false);
  });

  it('re-arms the marker on a second arrival at the same anchor', () => {
    revealReportAnchor('b-1');
    const target = document.getElementById('b-1');
    const removeAttribute = vi.spyOn(target as HTMLElement, 'removeAttribute');
    revealReportAnchor('b-1');
    expect(removeAttribute).toHaveBeenCalledWith(ARRIVAL_ATTRIBUTE);
    expect(target?.hasAttribute(ARRIVAL_ATTRIBUTE)).toBe(true);
  });

  it('constrains scoped reveals to the overlay scrollport and never falls back to scrollIntoView', () => {
    document.body.innerHTML =
      '<div id="page" style="overflow-y: hidden"><div id="overlay" style="overflow-y: auto">'
      + '<div id="scope"><article data-nc-report=""><h2 id="md-h-1">Second</h2></article></div>'
      + '</div></div>';
    const overlay = document.getElementById('overlay') as HTMLElement;
    const scope = document.getElementById('scope') as HTMLElement;
    const target = document.getElementById('md-h-1') as HTMLElement;
    const scrollTo = vi.fn();
    overlay.scrollTo = scrollTo;
    const scrollIntoView = vi.spyOn(target, 'scrollIntoView');
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 800));
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 120, 400, 32));
    Object.defineProperty(overlay, 'clientHeight', { configurable: true, value: 800 });
    Object.defineProperty(overlay, 'scrollHeight', { configurable: true, value: 800 });

    // Non-overflowing overlay: no scrollTo, no scrollIntoView, arrival still fires.
    revealReportAnchor('md-h-1', scope, 'auto');
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(target.hasAttribute(ARRIVAL_ATTRIBUTE)).toBe(true);

    // Overflowing overlay: scrolls overlay directly without scrollIntoView.
    Object.defineProperty(overlay, 'scrollHeight', { configurable: true, value: 1600 });
    revealReportAnchor('md-h-1', scope, 'auto');
    expect(scrollTo).toHaveBeenCalledWith({ top: 120, behavior: 'auto' });
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
