import '../../styles/entry.css';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';

import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import { ReportDocument } from '../../features/report/document/public.tsx';
import { Dialog } from '../../ui/dialog/public.tsx';
import { Drawer } from '../../ui/drawer/public.tsx';
import { PanelCard } from '../../ui/panel-card/public.tsx';

let previousTheme: string | null;
beforeEach(async () => { previousTheme = document.documentElement.getAttribute('data-theme'); await page.viewport(1400, 900); });
afterEach(() => {
  cleanup();
  if (previousTheme === null) document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', previousTheme);
});

function reference(theme: 'light' | 'dark') {
  document.documentElement.setAttribute('data-theme', theme);
  render(<div style={{ position: 'relative', width: 1200, height: 700, containerType: 'inline-size' }}>
    <Drawer open title="Shared card reference" onClose={() => {}}>Conversation</Drawer>
  </div>);
  const style = getComputedStyle(screen.getByRole('complementary', { name: 'Shared card reference' }));
  expect(style.borderRadius).toBe('16px');
  expect(style.boxShadow).not.toBe('none');
  return style;
}

function expectFrame(element: Element, expected: CSSStyleDeclaration, shadow = expected.boxShadow) {
  const actual = getComputedStyle(element);
  expect(actual.borderRadius).toBe(expected.borderRadius);
  expect(actual.boxShadow).toBe(shadow);
  expect(actual.borderWidth).toBe(expected.borderWidth);
  expect(actual.backgroundColor).toBe(expected.backgroundColor);
  expect(actual.overflow).toBe('hidden');
}

for (const theme of ['light', 'dark'] as const) {
  it(`uses the shared card frame with preview elevation for real file links (${theme})`, async () => {
    const expected = reference(theme);
    const { container } = render(<>
      <div style={{ boxShadow: 'var(--shadow-sheet)' }} />
      <div style={{ boxShadow: 'var(--shadow-preview)' }} />
    </>);
    const sheetShadow = getComputedStyle(container.children[0]).boxShadow;
    const previewShadow = getComputedStyle(container.children[1]).boxShadow;
    expect(expected.boxShadow).toBe(sheetShadow);
    expect(previewShadow).not.toBe('none');
    expect(previewShadow).not.toBe(sheetShadow);
    const files: WorkspaceFilePort = {
      readFile: path => Promise.resolve({ path, text: '# File contents', size: 15, truncated: false }),
      rawUrl: path => `/workspace/${path}`,
    };
    const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '[Notes](./notes.md)', blocks: null };
    render(<ReportDocument report={report} empty={null} fileRoot="/repo"
      linkPreview={{ files, trackId: 'frame-test', report }} onOpenFileLink={() => {}} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Notes' }), { key: 'ArrowDown' });
    const preview = await screen.findByRole('dialog', { name: 'Preview: Notes' });
    await screen.findByRole('heading', { name: 'File contents' });
    expectFrame(preview, expected, previewShadow);
  });

  it(`shares the conversation frame with modal card surfaces (${theme})`, () => {
    const expected = reference(theme);
    render(<Dialog purpose="info" origin={{ kind: 'surface-center' }} open title="Files" onClose={() => {}}><button type="button">Choose file</button></Dialog>);
    expectFrame(screen.getByRole('dialog', { name: 'Files' }).firstElementChild!, expected);
  });

  it(`uses the shared card frame with floating elevation for context panels (${theme})`, () => {
    const expected = reference(theme);
    render(<section aria-label="Context panel"><PanelCard>Context</PanelCard></section>);
    const panel = screen.getByRole('region', { name: 'Context panel' }).firstElementChild!;
    const actual = getComputedStyle(panel);
    expect(actual.borderRadius).toBe(expected.borderRadius);
    expect(actual.boxShadow).not.toBe('none');
    expect(actual.borderWidth).toBe(expected.borderWidth);
    expect(actual.backgroundColor).toBe(expected.backgroundColor);
    expect(actual.overflow).toBe('hidden');
  });
}
