import { describe, expect, it } from 'vitest';
import { buildHtmlPreviewDocument, classifyFence, hasExternalCssReference, normalizeSvgNamespace, sanitizeSvgPreview } from './fence-preview.ts';
import { sanitizeMermaidSvg } from './mermaid-diagram.tsx';

describe('fence classification', () => {
  it.each([
    ['Mermaid', undefined, 'mermaid', 'preview'],
    ['html', 'layout PREVIEW another', 'html', 'preview'],
    ['HTML-PREVIEW', undefined, 'html', 'preview'],
    ['HTML', 'preview-wide', 'html', 'source'],
    ['html', undefined, 'html', 'source'],
    ['SVG', 'Preview', 'svg', 'preview'],
    ['SvG-PrEvIeW', undefined, 'svg', 'preview'],
    ['svg', undefined, 'svg', 'source'],
  ])('classifies %s with meta %s', (language, meta, kind, defaultView) => {
    expect(classifyFence(language, meta, '')).toEqual({ kind, defaultView });
  });

  it('keeps unknown languages and oversized fences in the source renderer', () => {
    expect(classifyFence('javascript', 'preview', 'hello')).toBeNull();
    expect(classifyFence(undefined, 'preview', 'hello')).toBeNull();
    expect(classifyFence('mermaid', undefined, 'x'.repeat(65_536))).not.toBeNull();
    expect(classifyFence('mermaid', undefined, 'x'.repeat(65_537))).toBeNull();
  });
});

describe('HTML preview document', () => {
  it.each([
    ['<button>Start</button>', true],
    ['<!doctype html><html lang="en"><head><title>Chart</title></head><body>Chart</body></html>', false],
    ['<!-- Leading comment -->\n<HTML lang="en"><body>Chart</body></HTML>', false],
    ['<!-- Unclosed comment <html>', true],
    ['<p>Visible</p><!-- Unclosed comment', true],
  ])('inserts the policy, theme and complete bridge before %s', (html, fragment) => {
    const doc = buildHtmlPreviewDocument(html, 'test-token', { scheme: 'dark', tokens: { '--text': '#ddd' } });
    expect(doc).toMatch(/^<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/);
    const opening = doc.slice(0, doc.lastIndexOf(html));
    expect(opening).toContain("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'");
    expect(opening).toContain('color-scheme: dark; --text: #ddd;');
    expect(opening.includes('margin: 0')).toBe(fragment);
    expect(opening).toContain('DOMContentLoaded');
    expect(opening).toContain('new ResizeObserver');
    expect(opening).toContain('md-preview:resize');
    expect(opening).toContain('md-preview:ready');
    expect(opening).toContain('md-preview:theme');
    expect(opening).toContain('new MessageChannel');
    expect(opening).toMatch(/<script>[\s\S]*?<\/script>\s*$/);
    expect(doc.endsWith(html)).toBe(true);
  });
});

describe('SVG namespace', () => {
  it('adds the default namespace to a bare SVG root following an XML declaration or comment', () => {
    const prefix = '<?xml version="1.0"?>\n<!-- <svg /> -->\n';
    expect(normalizeSvgNamespace(prefix + '<svg width="20" aria-label="example xmlns=ignored >"><rect/></svg>'))
      .toBe(prefix + '<svg xmlns="http://www.w3.org/2000/svg" width="20" aria-label="example xmlns=ignored >"><rect/></svg>');
  });
  it('preserves an existing default namespace and leaves non-SVG roots untouched', () => {
    const declared = '<svg xmlns = \'http://www.w3.org/2000/svg\' />';
    expect(normalizeSvgNamespace(declared)).toBe(declared);
    expect(normalizeSvgNamespace('<div><svg /></div>')).toBe('<div><svg /></div>');
    expect(normalizeSvgNamespace('<?xml version="1.0" <svg/>')).toBe('<?xml version="1.0" <svg/>');
    expect(normalizeSvgNamespace('<svg width="20>')).toBe('<svg width="20>');
  });
});

it('scans a 64 KiB markup prolog without backtracking', () => {
  const prefix = '<!-- --><? ?> '.repeat(4_682).padEnd(65_536, ' ');
  const html = '<!-- -->'.repeat(8_192);
  const before = performance.now();
  const document = buildHtmlPreviewDocument(html, 'test-token', { scheme: 'light', tokens: {} });
  const normalized = normalizeSvgNamespace(prefix);
  const elapsed = performance.now() - before;
  expect(document).toContain('body { margin: 0');
  expect(normalized).toBe(prefix);
  expect(elapsed).toBeLessThan(500);
});

it.each([
  ['stroke: blue; fill: URL( "#paint" ); marker-end: url(#arrow)', false],
  ['filter: url(https://example.invalid/filter.svg)', true],
  ['mask: url(relative.svg#mask)', true],
  ['@IMPORT "https://example.invalid/style.css";', true],
  ['fill: url(#paint); stroke: red\\blue', true],
  ['background: image-set("https://example.invalid/image.png" 1x)', true],
])('checks CSS resource references in %s', (css, expected) => {
  expect(hasExternalCssReference(css)).toBe(expected);
});

it('sanitizes an SVG image document and preserves local fragment references', async () => {
  const result = await sanitizeSvgPreview(`<svg onload="noop()" xmlns="urn:wrong" xmlns:xlink="http://www.w3.org/1999/xlink">
    <script>noop()</script>
    <foreignObject><p>Removed</p></foreignObject>
    <defs><rect id="sample" /><linearGradient id="paint" /></defs>
    <style>@import "https://example.invalid/style.css";</style>
    <style>rect { fill: url(#paint); }</style>
    <text><textPath href="#sample">Label</textPath></text>
    <image href="https://example.invalid/image.png" xlink:href="https://example.invalid/link.png" />
    <rect style="filter: url( 'https://example.invalid/filter.svg' )" />
    <rect style="fill: url(#paint)" />
    <rect id="local" fill="url(#paint)" />
    <rect id="external" fill="url(https://example.invalid/fill.svg)" filter="URL(https://example.invalid/filter.svg)"
      mask="url(https://example.invalid/mask.svg)" clip-path="url(https://example.invalid/clip.svg)" />
    <use href="#sample" xlink:href="https://example.invalid/mixed.svg#sample" />
    <use xlink:href="#sample" />
    <use href="https://example.invalid/external.svg#sample" />
    <use />
    <image href="data:image/png;base64,AAAA" />
  </svg>`);
  expect(result).toBeTruthy();
  const doc = new DOMParser().parseFromString(result!, 'image/svg+xml');
  expect(doc.documentElement.namespaceURI).toBe('http://www.w3.org/2000/svg');
  expect(doc.querySelector('script, [onload], foreignObject')).toBeNull();
  expect(result).not.toContain('example.invalid');
  expect(doc.querySelectorAll('style')).toHaveLength(1);
  expect(doc.querySelector('[style]')?.getAttribute('style')).toBe('fill: url(#paint)');
  expect(doc.querySelector('textPath')?.getAttribute('href')).toBe('#sample');
  expect(doc.getElementById('local')?.getAttribute('fill')).toBe('url(#paint)');
  expect(doc.getElementById('external')?.getAttributeNames()).toEqual(['id']);
  expect([...doc.querySelectorAll('use')].map(use => [use.getAttribute('href'), use.getAttribute('xlink:href')]))
    .toEqual([['#sample', null], [null, '#sample']]);
  expect(doc.querySelector('image[href]')).toBeNull();
  await expect(sanitizeSvgPreview('<p>Only prose</p>')).resolves.toBeNull();
});

it('preserves diagram labels and markers while removing executable SVG content', async () => {
  const result = await sanitizeMermaidSvg(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="noop()"
    style="filter: url(https://example.invalid/root.svg)">
    <script>noop()</script>
    <foreignObject><p>Removed</p></foreignObject>
    <image href="https://example.invalid/track.png" />
    <style>path { filter: url(https://example.invalid/styles.svg); }</style>
    <style>path { stroke: blue; }</style>
    <defs><marker id="arrow"><path d="M 0 0 L 5 5" /></marker></defs>
    <path d="M 0 0 L 10 10" marker-end="url(#arrow)" mask="url(https://example.invalid/mask.svg)" />
    <text><textPath xlink:href=" https://example.invalid/symbol.svg#external ">External</textPath></text>
    <text><textPath xlink:href="#arrow">Local</textPath></text>
    <a href="javascript:void(0)"><text text-anchor="middle">Label</text></a>
  </svg>`);
  const doc = new DOMParser().parseFromString(result, 'image/svg+xml');
  expect(doc.querySelector('script, [onload], a[href], foreignObject, image')).toBeNull();
  expect(doc.querySelectorAll('textPath')[0]?.hasAttribute('xlink:href')).toBe(false);
  expect(doc.querySelectorAll('textPath')[1]?.getAttribute('xlink:href')).toBe('#arrow');
  expect(doc.querySelector('text[text-anchor="middle"]')?.textContent).toBe('Label');
  expect(doc.querySelector('marker')?.id).toBe('arrow');
  expect(doc.querySelector('path[marker-end]')?.getAttribute('marker-end')).toBe('url(#arrow)');
  expect(doc.querySelector('svg[style], path[mask]')).toBeNull();
  expect([...doc.querySelectorAll('style')].map(style => style.textContent)).toEqual(['path { stroke: blue; }']);
});
