import '../../styles/entry.css';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import { trackWorkspaceRawFileUrl } from '../../../../core/domain/fs.ts';
import { WorkspaceFileView } from './workspace-file-view.tsx';

declare module 'vitest/browser' {
  interface BrowserCommands {
    mockWorkspaceRawFile(path: string, response?: { contentType: string; csp: string; body: string }): Promise<void>;
  }
}

const rawUrl = (path: string) => trackWorkspaceRawFileUrl('preview-test', path);
const htmlPath = 'chart.html';
const svgPath = 'chart.svg';
afterEach(async () => {
  cleanup();
  await commands.probePreviewRequests('stop');
  await commands.mockWorkspaceRawFile(htmlPath);
  await commands.mockWorkspaceRawFile(svgPath);
});

function mount(requestPath: string, resolvedPath: string, text: string) {
  render(<WorkspaceFileView path={requestPath} files={{
    rawUrl,
    readFile: () => Promise.resolve({ path: resolvedPath, text, truncated: false, size: text.length }),
  }} />);
}

it('lets the HTML response run interactive code with an opaque origin and a restrictive CSP', async () => {
  await commands.probePreviewRequests('start', '<p>Destination</p>');
  const body = `<!doctype html><button id="change">Change</button>
<button onclick="location.href='https://example.invalid/navigation'">Navigate</button>
<script>
const button = document.getElementById('change');
try { void window.parent.document; } catch (error) { button.dataset.ncOrigin = error.name; }
window.addEventListener('securitypolicyviolation', event => {
  if (event.blockedURI === 'https://example.invalid/fetch') button.dataset.ncCsp = event.effectiveDirective;
  if (event.blockedURI === 'https://example.invalid/image.png') button.dataset.ncImage = event.effectiveDirective;
  if (event.blockedURI === 'https://example.invalid/script.js') button.dataset.ncScript = event.effectiveDirective;
});
button.addEventListener('click', () => {
  button.textContent = 'Changed';
  fetch('https://example.invalid/fetch').catch(() => {});
});
</script>
<img src="https://example.invalid/image.png" hidden>
<script src="https://example.invalid/script.js"></script>`;
  await commands.mockWorkspaceRawFile(htmlPath, {
    contentType: 'text/html; charset=utf-8',
    csp: "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
      + "img-src data: blob:; font-src data:; media-src data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    body,
  });
  mount(htmlPath, htmlPath, body);
  expect((await screen.findByTitle(htmlPath)).getAttribute('sandbox')).toBe('allow-scripts');
  const frame = page.frameLocator(page.getByTitle(htmlPath));
  const readButton = () => commands.readPreviewFrameElement(htmlPath, '#change');
  await expect.poll(readButton).toMatchObject({ text: 'Change', data: { ncOrigin: 'SecurityError' } });
  await frame.getByRole('button', { name: 'Change', exact: true }).click();
  await expect.poll(readButton).toMatchObject({
    text: 'Changed', data: { ncCsp: 'connect-src', ncImage: 'img-src', ncScript: 'script-src-elem' },
  });
  expect(await commands.probePreviewRequests('read')).toEqual([]);
  await frame.getByRole('button', { name: 'Navigate' }).click();
  await expect.poll(() => commands.readPreviewFrameElement(htmlPath, 'p')).toMatchObject({ text: 'Destination' });
  expect(await commands.probePreviewRequests('read')).toEqual(['/navigation']);
});

it('disables scripts when an HTML path resolves to a raw SVG with strict sandbox CSP', async () => {
  const body = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="40">
<text x="5" y="20" id="label">SVG loaded</text>
<script>document.getElementById('label').textContent = 'Script ran';</script>
</svg>`;
  await commands.mockWorkspaceRawFile(svgPath, { contentType: 'image/svg+xml', csp: 'sandbox', body });
  mount(htmlPath, svgPath, body);
  expect((await screen.findByTitle(svgPath)).getAttribute('sandbox')).toBe('allow-scripts');
  await expect.poll(() => commands.readPreviewFrameElement(svgPath, 'svg text')).toMatchObject({ text: 'SVG loaded' });
});
