import '../../styles/entry.css';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import type { SafeBlock } from '../../../../core/markdown/public.ts';
import { MarkdownBlocks } from './public.tsx';

declare module 'vitest/browser' {
  interface BrowserCommands {
    readPreviewFrameElement(title: string, selector: string): Promise<{
      text: string; data: Record<string, string>; scheme: string; themeText: string;
    }>;
    probePreviewRequests(action: 'start' | 'read' | 'stop', navigationHtml?: string): Promise<string[]>;
  }
}

const originalTheme = document.documentElement.getAttribute('data-theme');
afterEach(async () => {
  cleanup();
  await commands.probePreviewRequests('stop');
  if (originalTheme === null) document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', originalTheme);
});

function fence(info: string, code: string) {
  const [language, meta] = info.split(' ', 2);
  const block: SafeBlock = {
    type: 'code', language, meta: meta ?? null, value: code,
    position: { start: { line: 1, column: 1, offset: 0 }, end: { offset: code.length } },
  };
  return <MarkdownBlocks blocks={[block]} presentation={{}} />;
}

const graph = 'flowchart LR\nA[Start here] --> B[Finish here]';
const invalidGraph = 'flowchart LR\nA[';
const vennDiagram = 'venn-beta\nset A["First set"]';
const c4Diagram = (personColor: string) =>
  `---\nconfig:\n  c4:\n    person_bg_color: "${personColor}"\n---\nC4Context\nPerson(u, "User")`;
const mermaidSvg = () => document.querySelector<SVGSVGElement>('[data-nc-mermaid-preview] > svg');
const viewButton = (name: string) => page.getByRole('button', { name, exact: true });

it('renders Mermaid labels and arrows, switches views and follows the host theme', async () => {
  document.documentElement.dataset.theme = 'light';
  render(fence('mermaid', graph));
  await expect.poll(() => mermaidSvg()?.textContent ?? '', { timeout: 8000 }).toContain('Start here');
  await expect.poll(() => mermaidSvg()?.querySelector('path[marker-end]')?.getAttribute('marker-end')).toMatch(/^url\(#/);
  const light = mermaidSvg()!.id;
  const lightStyle = mermaidSvg()!.querySelector('style')?.textContent?.replaceAll(light, '');
  expect(lightStyle).toBeTruthy();
  document.documentElement.dataset.theme = 'dark';
  await expect.poll(() => mermaidSvg()?.id).not.toBe(light);
  const dark = mermaidSvg()!.id;
  expect(mermaidSvg()!.querySelector('style')?.textContent?.replaceAll(dark, '')).not.toBe(lightStyle);

  await viewButton('Source').click();
  expect(screen.getByLabelText('Code').textContent).toBe(graph);
  expect(mermaidSvg()).toBeNull();
  expect(screen.getByRole('button', { name: 'Copy code' })).toBeTruthy();
  await viewButton('Preview').click();
  await expect.poll(() => mermaidSvg()?.textContent ?? '').toContain('Finish here');
});

it('retains the last valid Mermaid diagram during invalid streaming updates', async () => {
  const stream = (main: string, companion: string) => <>{fence('mermaid', main)}
    {fence('mermaid', `flowchart LR\nA[Another diagram] --> B[${companion}]`)}</>;
  const { rerender } = render(stream(graph, 'Before'));
  await expect.poll(() => document.querySelectorAll('[data-nc-mermaid-preview] > svg').length, { timeout: 8000 }).toBe(2);
  const previous = mermaidSvg();
  rerender(stream(invalidGraph, 'After'));
  await expect.poll(() => document.querySelectorAll('[data-nc-mermaid-preview] > svg')[1]?.textContent ?? '').toContain('After');
  expect(mermaidSvg()).toBe(previous);
  await screen.findByText(/Showing last valid diagram/);
  rerender(stream(graph.replace('Start here', 'Updated start'), 'After'));
  await expect.poll(() => mermaidSvg()?.textContent ?? '').toContain('Updated start');
  expect(screen.queryByText(/Showing last valid diagram/)).toBeNull();
});

it.each([
  ['flowchart image node', 'flowchart LR\nA@{ img: "https://example.invalid/track.png" }'],
  ['sequence actor icon', 'sequenceDiagram\nactor Alice\nproperties Alice: {"icon":"https://example.invalid/track.png"}\nAlice->>Bob: Hello'],
])('rejects a Mermaid %s before it requests an image', async (_name, code) => {
  await commands.probePreviewRequests('start');
  render(fence('mermaid', code));
  await screen.findByText('Mermaid previews cannot display external images.', {}, { timeout: 8000 });
  expect(document.querySelector('image, img')).toBeNull();
  expect(await commands.probePreviewRequests('read')).toEqual([]);
});

it.each([
  ['block-beta classDef', 'block-beta\nA["Start"]\nclassDef paint filter:url(https://example.invalid/css.png)\nclass A paint'],
  ['block-beta style', 'block-beta\nA["Start"]\nstyle A filter:url(https://example.invalid/css.png)'],
  ['stateDiagram style', 'stateDiagram-v2\nA --> B\nstyle A filter:url(https://example.invalid/css.png)'],
  ['classDiagram style', 'classDiagram\nclass A\nstyle A filter:url(https://example.invalid/css.png)'],
  ['sequenceDiagram background', 'sequenceDiagram\nrect url(https://example.invalid/css.png)\nAlice->>Bob: Hi\nend'],
  ['venn-beta style', `${vennDiagram}\nstyle A fill:"url(https://example.invalid/venn.svg#p)"`],
  ['C4Context frontmatter', c4Diagram('url(https://example.invalid/c4.svg#p)')],
  // The flowchart grammar accepts CSS escapes and rejects literal parentheses in style lists.
  ['flowchart classDef', 'flowchart LR\nA:::paint --> B\nclassDef paint fill:red\\blue'],
  ['flowchart style', 'flowchart LR\nA --> B\nstyle A fill:red\\blue'],
  ['flowchart linkStyle', 'flowchart LR\nA --> B\nlinkStyle default stroke:red\\blue'],
])('rejects unsafe CSS in Mermaid %s before rendering', async (_name, code) => {
  await commands.probePreviewRequests('start');
  render(fence('mermaid', code));
  await screen.findByText('Mermaid previews cannot load external resources.', {}, { timeout: 8000 });
  expect(mermaidSvg()).toBeNull();
  expect(await commands.probePreviewRequests('read')).toEqual([]);
});

it.each([
  ['block-beta', 'block-beta\nA["Start"]\nstyle A fill:#f00', 'Start'],
  ['stateDiagram', 'stateDiagram-v2\nA --> B\nstyle A fill:#f00', 'A'],
  ['classDiagram', 'classDiagram\nclass Example\nstyle Example fill:#f00', 'Example'],
  ['venn-beta', `${vennDiagram}\nstyle A fill:#f00`, 'First set'],
  ['C4Context', c4Diagram('#f00'), 'User'],
])('renders Mermaid %s with benign styles', async (_name, code, label) => {
  render(fence('mermaid', code));
  await expect.poll(() => mermaidSvg()?.textContent ?? '', { timeout: 8000 }).toContain(label);
});

it.each(['classDef paint', 'style A'])('never loads a literal CSS URL from flowchart %s', async declaration => {
  await commands.probePreviewRequests('start');
  render(fence('mermaid', `flowchart LR\nA --> B\n${declaration} filter:url(https://example.invalid/css.png)`));
  await screen.findByText(/Unable to render this Mermaid diagram|Mermaid previews cannot load external resources/);
  expect(mermaidSvg()).toBeNull();
  expect(await commands.probePreviewRequests('read')).toEqual([]);
});

it('allows Mermaid prose labels that mention URL syntax', async () => {
  render(fence('mermaid', 'flowchart LR\nA["Example: url(https://example.invalid/css.png)"] --> B[Finish]'));
  await expect.poll(() => mermaidSvg()?.textContent ?? '').toContain('url(https://example.invalid/css.png)');
});

it.each([
  ['defaults', ''],
  ['an init directive', "%%{init: {'themeCSS': 'rect{cursor:url(https://example.invalid/override.png),auto;fill:red}',"
    + " 'securityLevel': 'loose', 'htmlLabels': true, 'dompurifyConfig': {'FORBID_TAGS': []}}}%%\n"],
  ['frontmatter', '---\nconfig:\n  securityLevel: loose\n  htmlLabels: true\n  themeCSS: "rect{fill:red}"\n---\n'],
])('keeps Mermaid label resources out of the document with %s', async (_name, directive) => {
  await commands.probePreviewRequests('start');
  render(fence('mermaid', directive + 'flowchart LR\nA["Label <img src=\'https://example.invalid/label.png\'>"] --> B[Finish]'));
  await expect.poll(() => mermaidSvg()?.textContent ?? '', { timeout: 8000 }).toContain('Finish');
  expect(mermaidSvg()?.querySelector('img, image, foreignObject')).toBeNull();
  expect(mermaidSvg()?.querySelector('style')?.textContent).not.toContain('override.png');
  expect(mermaidSvg()?.querySelector('style')?.textContent).not.toContain('fill:red');
  expect(await commands.probePreviewRequests('read')).toEqual([]);
});

it('serializes theme changes across concurrent Mermaid diagram types', async () => {
  document.documentElement.dataset.theme = 'light';
  render(<>{fence('mermaid', graph)}{fence('mermaid', 'sequenceDiagram\nAlice->>Bob: A greeting')}</>);
  const diagrams = () => [...document.querySelectorAll('[data-nc-mermaid-preview] > svg')];
  await expect.poll(() => diagrams().map(svg => svg.textContent), { timeout: 8000 })
    .toEqual([expect.stringContaining('Start here'), expect.stringContaining('A greeting')]);
  const diagramStyles = () => diagrams().map(svg => svg.querySelector('style')?.textContent?.replaceAll(svg.id, ''));
  const light = diagramStyles();
  const lightIds = diagrams().map(svg => svg.id);
  expect(new Set(lightIds).size).toBe(2);
  document.documentElement.dataset.theme = 'dark';
  await expect.poll(() => diagrams().filter(svg => !lightIds.includes(svg.id)).length).toBe(2);
  expect(diagramStyles()[0]).not.toBe(light[0]);
  expect(diagramStyles()[1]).not.toBe(light[1]);
  expect(diagrams().map(svg => svg.textContent))
    .toEqual([expect.stringContaining('Start here'), expect.stringContaining('A greeting')]);
});

it('keeps Source available when the first Mermaid diagram is invalid', async () => {
  render(fence('mermaid', invalidGraph));
  await screen.findByText('Unable to render this Mermaid diagram.');
  expect(mermaidSvg()).toBeNull();
  await viewButton('Source').click();
  expect(screen.getByLabelText('Code').textContent).toBe(invalidGraph);
});

it('keeps a Source choice for an opt-in preview during a content update', async () => {
  const { rerender } = render(fence('html preview', '<p>Original</p>'));
  await viewButton('Source').click();
  rerender(fence('html preview', '<p>Updated</p>'));
  expect(screen.getByLabelText('Code').textContent).toBe('<p>Updated</p>');
  expect(screen.queryByTitle('HTML preview')).toBeNull();
});

const interactiveHtml = `<button id="grow">Grow</button>
<div id="body-extension"></div>
<script>
const button = document.getElementById('grow');
try { void window.parent.document; } catch (error) { button.dataset.ncOrigin = error.name; }
window.addEventListener('securitypolicyviolation', event => {
  if (event.blockedURI === 'https://example.invalid/fetch') button.dataset.ncCsp = event.effectiveDirective;
  if (event.blockedURI === 'https://example.invalid/image.png') button.dataset.ncImage = event.effectiveDirective;
  if (event.blockedURI === 'https://example.invalid/script.js') button.dataset.ncScript = event.effectiveDirective;
});
button.addEventListener('click', () => {
  const grown = button.textContent === 'Grow';
  button.textContent = grown ? 'Shrink' : 'Grow';
  document.getElementById('body-extension').style.height = grown ? '260px' : '0';
  fetch('https://example.invalid/fetch').catch(() => {});
});
</script>
<img src="https://example.invalid/image.png" hidden>
<script src="https://example.invalid/script.js"></script>`;
const readHtmlButton = () => commands.readPreviewFrameElement('HTML preview', 'button');

it.each([
  ['html preview', interactiveHtml],
  ['html-preview', `<!doctype html><html><head><title>Example</title></head><body>${interactiveHtml}<!-- trailing comment`],
])('runs %s in an opaque iframe with isolated interaction and CSP', async (info, html) => {
  document.documentElement.dataset.theme = 'light';
  await commands.probePreviewRequests('start');
  render(fence(info, html));
  const locator = page.getByTitle('HTML preview');
  const frame = page.frameLocator(locator);
  const element = locator.element() as HTMLIFrameElement;
  const button = frame.getByRole('button');
  expect(element.getAttribute('sandbox')).toBe('allow-scripts');
  expect(element.getAttribute('referrerpolicy')).toBe('no-referrer');
  await expect.poll(async () => (await readHtmlButton()).data.ncOrigin).toBe('SecurityError');
  await expect.poll(() => element.clientHeight).toBe(48);

  await button.click();
  await expect.poll(readHtmlButton).toMatchObject({
    text: 'Shrink', data: { ncCsp: 'connect-src', ncImage: 'img-src', ncScript: 'script-src-elem' },
  });
  expect(await commands.probePreviewRequests('read')).toEqual([]);
  await expect.poll(() => element.clientHeight).toBeGreaterThan(260);

  document.documentElement.dataset.theme = 'dark';
  const darkText = getComputedStyle(document.documentElement).getPropertyValue('--text').trim();
  await expect.poll(readHtmlButton).toMatchObject({ scheme: 'dark', themeText: darkText });
  expect(element.style.colorScheme).toBe('dark');
  await button.click();
  await expect.poll(readHtmlButton).toMatchObject({ text: 'Grow' });
  await expect.poll(() => element.clientHeight).toBe(48);
});

it('follows prefers-color-scheme when the root has no explicit theme', async () => {
  document.documentElement.removeAttribute('data-theme');
  try {
    await commands.probePreviewRequests('start');
    render(fence('html preview', interactiveHtml));
    await expect.poll(readHtmlButton).toMatchObject({ scheme: 'light' });
    await commands.emulateColorScheme('dark');
    await expect.poll(readHtmlButton).toMatchObject({ scheme: 'dark' });
  } finally {
    await commands.emulateColorScheme(null);
  }
});

it('keeps the HTML bridge in the initial document after same-frame navigation', async () => {
  document.documentElement.dataset.theme = 'light';
  await commands.probePreviewRequests('start', `<p>Destination</p><script>
    const status = document.querySelector('p');
    let bridgeMessages = 0;
    window.addEventListener('message', ({ data }) => {
      if (data?.token || data?.type?.startsWith('md-preview:')) bridgeMessages++;
      if (data === 'test:ping') status.dataset.ncBridgeMessages = String(bridgeMessages);
    });
    </script>`);
  const { rerender } = render(fence('html preview',
    '<button onclick="location.href=\'https://example.invalid/navigation\'">Navigate</button>'));
  const frame = screen.getByTitle<HTMLIFrameElement>('HTML preview');
  await expect.poll(() => frame.clientHeight).toBe(48);
  const load = new Promise<void>(resolve => frame.addEventListener('load', () => resolve(), { once: true }));
  await page.frameLocator(page.getByTitle('HTML preview')).getByRole('button').click();
  await load;
  document.documentElement.dataset.theme = 'dark';
  await expect.poll(() => frame.style.colorScheme).toBe('dark');
  frame.contentWindow?.postMessage('test:ping', '*');
  await expect.poll(() => commands.readPreviewFrameElement('HTML preview', 'p'))
    .toMatchObject({ text: 'Destination', data: { ncBridgeMessages: '0' } });
  expect(await commands.probePreviewRequests('read')).toEqual(['/navigation']);

  rerender(fence('html preview', '<p>Updated preview</p>'));
  await expect.poll(() => commands.readPreviewFrameElement('HTML preview', 'p'))
    .toMatchObject({ text: 'Updated preview', scheme: 'dark' });
  await expect.poll(() => screen.getByTitle<HTMLIFrameElement>('HTML preview').clientHeight).toBe(48);
});

it('requires both the preview window and its resize token and clamps accepted heights', async () => {
  render(fence('html preview', '<p>Short content</p>'));
  const frame = screen.getByTitle<HTMLIFrameElement>('HTML preview');
  await expect.poll(() => frame.clientHeight).toBe(48);
  const token = /const token = "([^"]+)"/.exec(frame.srcdoc)?.[1];
  expect(token).toBeTruthy();

  function resize(source: Window | null, messageToken: string | undefined) {
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source, data: { type: 'md-preview:resize', token: messageToken, height: 2000 },
      }));
    });
  }
  resize(window, token);
  resize(frame.contentWindow, 'different-preview');
  expect(frame.clientHeight).toBe(48);
  resize(frame.contentWindow, token);
  expect(frame.clientHeight).toBe(960);
});

const svg = `<svg width="80" height="40" onload="void 0">
<rect id="sample" width="80" height="40" fill="blue"/>
<script>document.getElementById('sample').setAttribute('fill', 'red');</script>
<foreignObject><p>Removed</p></foreignObject>
<image href="https://example.invalid/svg.png"/>
</svg>`;

it('displays a sanitized data SVG as an image at its native ratio', async () => {
  await commands.probePreviewRequests('start');
  render(fence('svg preview', svg));
  const image = await screen.findByRole<HTMLImageElement>('img', { name: 'SVG preview' });
  expect(image.src).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
  expect(decodeURIComponent(image.src.split(',')[1])).not.toMatch(/<script|onload|foreignObject|example\.invalid/);
  await image.decode();
  expect([image.naturalWidth, image.naturalHeight]).toEqual([80, 40]);
  const context = document.createElement('canvas').getContext('2d')!;
  context.drawImage(image, 0, 0);
  expect([...context.getImageData(1, 1, 1, 1).data]).toEqual([0, 0, 255, 255]);

  expect(await commands.probePreviewRequests('read')).toEqual([]);
  await viewButton('Source').click();
  expect(screen.getByLabelText('Code').textContent).toBe(svg);
  await expect.poll(() => document.querySelector('[data-nc-code-status="ready"][data-nc-code-language="xml"]')).not.toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
  await viewButton('Preview').click();
  expect((await screen.findByRole<HTMLImageElement>('img')).src).toBe(image.src);
});

it('renders local SVG reuse and removes external CSS and use references from the image', async () => {
  await commands.probePreviewRequests('start');
  render(fence('svg preview', `<svg width="40" height="20">
    <defs>
      <linearGradient id="grad"><stop stop-color="blue"/></linearGradient>
      <rect id="box" width="20" height="20" fill="url(#grad)"/>
    </defs>
    <use href="#box"/>
    <use href="https://example.invalid/x.svg#box" x="20"/>
    <rect x="20" width="20" height="20"
      fill="url(https://example.invalid/css.png)" filter="url(https://example.invalid/css.png)"
      mask="url(https://example.invalid/css.png)" clip-path="url(https://example.invalid/css.png)"
      opacity="0"/>
  </svg>`));
  const image = await screen.findByRole<HTMLImageElement>('img', { name: 'SVG preview' });
  const svg = new DOMParser().parseFromString(decodeURIComponent(image.src.split(',')[1]), 'image/svg+xml');
  expect(svg.querySelector('[id="box"]')?.getAttribute('fill')).toBe('url(#grad)');
  expect(svg.querySelectorAll('use')).toHaveLength(1);
  expect(svg.querySelector('use')?.getAttribute('href')).toBe('#box');
  const external = svg.querySelector('rect[x="20"]');
  expect(external).not.toBeNull();
  expect(external?.matches('[fill], [filter], [mask], [clip-path]')).toBe(false);
  expect(svg.documentElement.outerHTML).not.toContain('example.invalid');

  await image.decode();
  const context = document.createElement('canvas').getContext('2d')!;
  context.drawImage(image, 0, 0);
  expect([...context.getImageData(1, 1, 1, 1).data]).toEqual([0, 0, 255, 255]);
  expect(await commands.probePreviewRequests('read')).toEqual([]);
});

it('shows a notice when no SVG root survives', async () => {
  render(fence('svg preview', '<p>Only prose</p>'));
  await screen.findByText('Unable to display this SVG.');
  expect(screen.queryByRole('img')).toBeNull();
});

it.each([
  ['html', interactiveHtml, () => screen.queryByTitle('HTML preview')],
  ['svg', svg, () => screen.queryByRole('img', { name: 'SVG preview' })],
] as const)('starts plain %s in Source and mounts Preview only when requested', async (info, code, preview) => {
  render(fence(info, code));
  expect(screen.getByRole('button', { name: 'Source' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByLabelText('Code').textContent).toBe(code);
  expect(preview()).toBeNull();
  await viewButton('Preview').click();
  await expect.poll(preview).not.toBeNull();
});

it.each([
  ['html', '<p>Original</p>', '<p>Replacement</p>', () => screen.queryByTitle('HTML preview')],
  ['svg', svg, svg.replace('blue', 'green'), () => screen.queryByRole('img', { name: 'SVG preview' })],
] as const)('requires a new Preview choice when a plain %s fence is replaced and reinserted', async (info, original, replacement, preview) => {
  const { rerender } = render(fence(info, original));
  await viewButton('Preview').click();
  await expect.poll(preview).not.toBeNull();
  for (const code of [replacement, original]) {
    rerender(fence(info, code));
    expect(viewButton('Source').element().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByLabelText('Code').textContent).toBe(code);
    expect(preview()).toBeNull();
  }
});
