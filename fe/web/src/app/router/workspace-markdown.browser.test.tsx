import '../../styles/entry.css';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { commands, page, userEvent } from 'vitest/browser';
import { afterEach, expect, it, vi } from 'vitest';

import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import { WorkspaceFileOverlay } from '../../features/files/viewer/public.tsx';
import { DropdownMenu, DropdownMenuItem } from '../../ui/menu/public.tsx';
import { WorkspaceMarkdownDocument } from './use-track-file-viewer.tsx';
import { README_TRACK_ID, README_TRACK_URL, renderReadmeFixture } from './report-readme-fixture.tsx';

afterEach(() => { cleanup(); document.getSelection()?.removeAllRanges(); vi.restoreAllMocks(); document.body.replaceChildren(); });

function files(path: string, text: string): WorkspaceFilePort {
  return {
    readFile: () => Promise.resolve({ path, size: text.length, text, truncated: false }),
    rawUrl: (value) => `/raw?path=${encodeURIComponent(value)}`,
  };
}

it('renders Markdown through the same prose pipeline as the Report', async () => {
  await page.viewport(1200, 800);
  render(<div
    data-testid="markdown-frame"
    style={{
      position: 'relative', inlineSize: 1000, blockSize: 600,
      ['--document-measure' as string]: '568px',
      ['--document-start' as string]: '80px',
    }}
  >
    <WorkspaceFileOverlay
      path="README.md"
      files={files('README.md', '# README title\n\nA **rendered** paragraph.')}
      renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" />}
      wide
      onClose={vi.fn()}
    />
  </div>);

  await waitFor(() => {
    expect(document.querySelector('[data-nc-report]')).not.toBeNull();
  });
  expect(document.querySelector('[data-nc-workspace-file-source]')).toBeNull();
  expect(document.querySelector('[data-nc-report]')?.textContent)
    .toContain('README title');
  expect(document.querySelector('[data-nc-report]')?.textContent)
    .toContain('A rendered paragraph.');
  const frame = document.querySelector<HTMLElement>('[data-testid="markdown-frame"]')!;
  const heading = document.querySelector<HTMLElement>('[data-nc-report] h2')!;
  expect(Math.round(heading.getBoundingClientRect().width)).toBe(568);
  const frameRect = frame.getBoundingClientRect();
  const headingRect = heading.getBoundingClientRect();
  expect(Math.round(headingRect.left - frameRect.left)).toBe(80);
});

it('renders Markdown with a line citation as formatted prose scrolled to the target, with a Source toggle', async () => {
  await page.viewport(1200, 720);
  const filler = Array.from({ length: 18 }, (_, i) => `Opening paragraph ${i + 1}.`).join('\n\n');
  const essay = [
    '# Deleting AI Slop',
    '',
    filler,
    '',
    '1. First lesson.',
    '',
    '2. Second lesson.',
    '',
    '3. **Parallel worktrees** blew up target/.',
    '',
    '   ```toml',
    '   [profile.dev]',
    '   debug = 1',
    '   ```',
    '',
    '4. **Bad code** became too expensive to delete.',
    '',
    '## Picking a backend',
    '',
    'Closing summary.',
  ].join('\n');
  const targetLine = essay.split('\n').findIndex(line => line.startsWith('3. **Parallel worktrees**')) + 1;

  render(
    <div style={{ position: 'relative', inlineSize: 960, blockSize: 420, ['--document-measure' as string]: '640px', ['--document-start' as string]: '64px' }}>
      <WorkspaceFileOverlay
        path="docs/essays/01-rust-to-csharp.md"
        line={targetLine}
        openRequest={1}
        files={files('docs/essays/01-rust-to-csharp.md', essay)}
        renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" />}
        wide
        onClose={vi.fn()}
      />
    </div>,
  );

  // Defaults to rendered Markdown prose, highlighting the cited list item and scrolling it into view.
  await waitFor(() => {
    expect(document.querySelector('[data-nc-report]')).not.toBeNull();
  });
  expect(document.querySelector('[data-nc-workspace-file-source]')).toBeNull();
  const previewButton = screen.getByRole('button', { name: /^Preview$/ });
  const sourceButton = screen.getByRole('button', { name: /^Source$/ });
  expect(previewButton.getAttribute('aria-pressed')).toBe('true');
  expect(sourceButton.getAttribute('aria-pressed')).toBe('false');

  const highlighted = document.querySelector<HTMLElement>('[data-nc-markdown-highlight]')!;
  expect(highlighted).not.toBeNull();
  expect(highlighted.tagName).toBe('LI');
  expect(highlighted.textContent).toContain('Parallel worktrees');
  expect(highlighted.textContent).not.toContain('Bad code');

  const layer = document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!;
  await waitFor(() => {
    const layerRect = layer.getBoundingClientRect();
    const targetRect = highlighted.getBoundingClientRect();
    expect(targetRect.top).toBeGreaterThanOrEqual(layerRect.top);
    expect(targetRect.top).toBeLessThan(layerRect.bottom);
  });

  // Switching to Source shows wrapped CodeMirror highlighting the exact source line.
  sourceButton.click();
  expect(await screen.findByRole('textbox', { name: 'Code' })).toBeTruthy();
  expect(document.querySelector('[data-nc-report]')).toBeNull();
  await waitFor(() => {
    const marked = document.querySelector<HTMLElement>('[data-nc-code-highlight-line]');
    expect(marked?.textContent).toContain('Parallel worktrees');
  });

  // Switching back to Preview restores rendered Markdown cleanly.
  screen.getByRole('button', { name: /^Preview$/ }).click();
  await waitFor(() => {
    expect(document.querySelector('[data-nc-report]')).not.toBeNull();
  });
  expect(document.querySelector('[data-nc-workspace-file-source]')).toBeNull();
});

it('briefly highlights every cited block and list item on each explicit jump', async () => {
  const port = files('guide.md', 'Opening paragraph.\n\nCited paragraph.\n\n- First item.\n- Second item.\n\nClosing paragraph.');
  const view = (openRequest: number, restoreScroll = false) => (
    <WorkspaceFileOverlay path="guide.md" files={port} wide onClose={vi.fn()}
      line={3} endLine={6} openRequest={openRequest} restoreScroll={restoreScroll}
      renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" />} />
  );
  const { rerender } = render(view(1));
  const ordinary = await screen.findByText('Opening paragraph.');
  const targets = Array.from(document.querySelectorAll<HTMLElement>('[data-nc-markdown-highlight]'));
  expect(targets.map(target => target.tagName)).toEqual(['P', 'LI', 'LI']);
  const animations = () => targets.flatMap(target => target.getAnimations());
  const expectReadingStyle = () => {
    for (const target of targets) {
      expect(getComputedStyle(target).backgroundColor).toBe(getComputedStyle(ordinary).backgroundColor);
      expect(getComputedStyle(target).boxShadow).toBe('none');
    }
  };

  for (const target of targets) {
    expect(target.getAnimations()).toHaveLength(1);
    expect(getComputedStyle(target).backgroundColor).not.toBe(getComputedStyle(ordinary).backgroundColor);
  }
  await Promise.all(animations().map(animation => animation.finished));
  expectReadingStyle();
  rerender(view(1));
  expect(animations()).toHaveLength(0);

  rerender(view(2));
  for (const target of targets) expect(target.getAnimations()).toHaveLength(1);
  const replay = animations();
  rerender(view(3));
  for (const [index, target] of targets.entries()) {
    expect(target.getAnimations()).toHaveLength(1);
    expect(target.getAnimations()[0]).not.toBe(replay[index]);
  }
  await Promise.all(animations().map(animation => animation.finished));
  expectReadingStyle();

  rerender(view(4, true));
  expect(animations()).toHaveLength(0);
  expectReadingStyle();
  await commands.emulateReducedMotion(true);
  try {
    rerender(view(5));
    expect(animations()).toHaveLength(0);
    expectReadingStyle();
  } finally {
    await commands.emulateReducedMotion(false);
  }
  expect(animations()).toHaveLength(0);
});

it('keeps a refreshed Markdown file quiet after the reader has arrived', async () => {
  let text = 'Cited paragraph.';
  let refresh = () => {};
  const port: WorkspaceFilePort = {
    readFile: path => Promise.resolve({ path, text, size: text.length, truncated: false }),
    rawUrl: path => path,
    watch: (_, changed) => { refresh = changed; return () => {}; },
  };
  render(<WorkspaceFileOverlay path="guide.md" files={port} wide line={1} onClose={vi.fn()}
    renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" />} />);
  const cited = await screen.findByText('Cited paragraph.');
  await Promise.all(cited.getAnimations().map(animation => animation.finished));

  text += '\n\nA new note.';
  refresh();
  await screen.findByText('A new note.');
  expect(screen.getByText('Cited paragraph.').getAnimations()).toHaveLength(0);
});

it.each([false, true])('keeps reading position across parent renders and accepts new line requests (restored=%s)', async restored => {
  const port = files('notes.md', Array.from({ length: 160 }, (_, index) => `Paragraph ${index + 1}\n`).join('\n'));
  const onClose = vi.fn();
  const view = (restoreScroll: boolean, openRequest = 1, line = 120) => (
    <div style={{ position: 'relative', width: 800, height: 400 }}>
      <WorkspaceFileOverlay path="notes.md" files={port} renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" />} wide onClose={onClose}
        restoreScroll={restoreScroll} line={line} openRequest={openRequest} />
    </div>
  );
  const { rerender } = render(view(restored));
  await waitFor(() => expect(document.querySelector('[data-nc-markdown-highlight]')).not.toBeNull());
  const layer = document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!;
  if (restored) expect(layer.scrollTop).toBe(0);
  layer.scrollTop = 600;
  // Parent rerenders retain the entry's initial restoration decision.
  rerender(view(restored));
  expect(layer.scrollTop).toBe(600);
  // A new open request gets a fresh history entry, so highlighting can center.
  rerender(view(false, 2));
  expect(layer.scrollTop).toBeGreaterThan(600);
  const centered = layer.scrollTop;
  layer.scrollTop = 600;
  rerender(view(false, 3));
  expect(layer.scrollTop).toBe(centered);
  rerender(view(false, 3, 10));
  expect(layer.scrollTop).toBeLessThan(centered);
});

function setup() {
  const close = vi.fn();
  const files = {
    readFile: (path: string) => Promise.resolve({ path, text: '[Evidence](perga://source/src_0971fbde)', size: 48, truncated: false }),
    rawUrl: (path: string) => `/raw/${path}`,
  };
  render(<WorkspaceFileOverlay path="notes.md" files={files} wide onClose={close}
    renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" linkPreview={{ files, trackId: 't1', report: null, renderSource: () =>
      <DropdownMenu button={{ label: 'Evidence actions' }}><DropdownMenuItem label="Evidence item" /></DropdownMenu> }} />} />);
  return close;
}

it('dismisses a native preview menu and preview before its file viewer', async () => {
  const close = setup();
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Evidence' }), { key: 'ArrowDown' });
  await page.getByRole('button', { name: 'Evidence actions' }).click();
  await expect.element(page.getByRole('menuitem', { name: 'Evidence item' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  expect(close).not.toHaveBeenCalled();
  await expect.element(page.getByRole('menuitem', { name: 'Evidence item' })).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  expect(close).not.toHaveBeenCalled();
  await expect.element(page.getByRole('dialog', { name: 'Preview: Evidence' })).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  expect(close).toHaveBeenCalledOnce();
});

it('renders the left-gutter outline rail for multi-section Markdown previews and jumps to headings', async () => {
  await page.viewport(1400, 900);
  const filler = Array.from({ length: 18 }, (_, i) => `Filler paragraph ${i + 1}.`).join('\n\n');
  const doc = [
    '# System Architecture',
    '',
    'Top-level introduction.',
    '',
    '## Storage Layer',
    '',
    filler,
    '',
    '## Runtime Pipeline',
    '',
    'Pipeline conclusion.',
  ].join('\n');

  render(
    <>
      <div data-testid="underlying-report" data-nc-report="" style={{ blockSize: 120, overflow: 'auto' }}>
        <div id="md-h-2" style={{ marginBlockStart: 200 }}>Underlying report block</div>
      </div>
      <div style={{
        position: 'relative', inlineSize: 960, blockSize: 500,
        ['--document-measure' as string]: '640px',
        ['--document-start' as string]: '160px',
      }}>
        <WorkspaceFileOverlay
          path="docs/architecture.md"
          files={files('docs/architecture.md', doc)}
          renderMarkdown={args => <WorkspaceMarkdownDocument {...args} fileRoot="/repo" />}
          wide
          onClose={vi.fn()}
        />
      </div>
    </>,
  );

  await waitFor(() => {
    expect(document.querySelector('nav[aria-label="Outline"]')).not.toBeNull();
  });
  const rail = document.querySelector<HTMLElement>('nav[aria-label="Outline"]')!;
  const dots = [...rail.querySelectorAll<HTMLButtonElement>('button')];
  expect(dots.map(dot => dot.getAttribute('aria-label'))).toEqual([
    'System Architecture',
    'Storage Layer',
    'Runtime Pipeline',
  ]);

  await page.getByRole('button', { name: 'Runtime Pipeline' }).hover();
  await waitFor(() => expect(document.querySelector('[data-nc-rail-preview]')).not.toBeNull());
  expect(document.querySelector('[data-nc-rail-preview]')?.textContent).toContain('Runtime Pipeline');
  expect(document.querySelector('[data-nc-rail-preview]')?.textContent).toContain('Pipeline conclusion.');

  const underlying = document.querySelector<HTMLElement>('[data-testid="underlying-report"]')!;
  const layer = document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!;
  expect(layer.scrollTop).toBe(0);
  expect(underlying.scrollTop).toBe(0);
  await page.getByRole('button', { name: 'Runtime Pipeline' }).click();
  await waitFor(() => {
    expect(layer.scrollTop).toBeGreaterThan(0);
    expect(underlying.scrollTop).toBe(0);
    const target = layer.querySelector<HTMLElement>('[id="md-h-2"]')!;
    expect(target).not.toBeNull();
    const layerRect = layer.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    expect(targetRect.top).toBeGreaterThanOrEqual(layerRect.top - 2);
    expect(targetRect.top).toBeLessThan(layerRect.bottom);
  });
});

it('jumps to the last file heading inside a real TrackPage without scrolling the ancestor Track page', async () => {
  await page.viewport(1600, 900);
  const { router } = renderReadmeFixture(README_TRACK_URL);

  await expect.element(page.getByRole('button', { name: 'docs/README.md', exact: true })).toBeVisible();
  const trackPage = document.querySelector<HTMLElement>('[data-nc-track-page]')!;
  expect(trackPage.scrollHeight).toBeGreaterThan(trackPage.clientHeight);
  expect(trackPage.scrollTop).toBe(0);

  await router.navigate({
    to: '/track/$trackId',
    params: { trackId: README_TRACK_ID },
    search: { file: 'docs/README.md' },
  });
  await expect.element(page.getByRole('heading', { name: 'Documentation', exact: true })).toBeVisible();
  const layer = document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!;
  expect(layer.closest('[data-nc-track-page]')).toBe(trackPage);
  expect(trackPage.scrollTop).toBe(0);
  expect(layer.scrollTop).toBe(0);

  await waitFor(() => {
    expect(layer.querySelector('nav[aria-label="Outline"]')).not.toBeNull();
  });
  const lastDot = [...layer.querySelectorAll<HTMLButtonElement>('nav[aria-label="Outline"] button')].at(-1);
  expect(lastDot?.getAttribute('aria-label')).toBe('Documentation topic 17');
  await userEvent.click(lastDot!);

  let previous = -1;
  let stable = 0;
  await expect.poll(() => {
    const current = layer.scrollTop;
    stable = current === previous && current > 0 ? stable + 1 : 0;
    previous = current;
    return stable;
  }, { interval: 50, timeout: 5_000 }).toBeGreaterThanOrEqual(3);

  expect(layer.scrollTop).toBeGreaterThan(200);
  expect(trackPage.scrollTop).toBe(0);
  await waitFor(() => {
    const target = layer.querySelector<HTMLElement>('[data-nc-arrived]');
    expect(target?.textContent).toBe('Documentation topic 17');
  });

  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('region', { name: 'File docs/README.md' })).not.toBeInTheDocument();
  expect(trackPage.scrollTop).toBe(0);
});

it('keeps the ancestor Track page stationary when clicking an already-visible heading in a short file', async () => {
  await page.viewport(1600, 900);
  const { router } = renderReadmeFixture(README_TRACK_URL);

  await expect.element(page.getByRole('button', { name: 'docs/README.md', exact: true })).toBeVisible();
  const trackPage = document.querySelector<HTMLElement>('[data-nc-track-page]')!;
  expect(trackPage.scrollHeight).toBeGreaterThan(trackPage.clientHeight);
  expect(trackPage.scrollTop).toBe(0);

  await router.navigate({
    to: '/track/$trackId',
    params: { trackId: README_TRACK_ID },
    search: { file: 'docs/../README.md' },
  });
  await expect.element(page.getByRole('heading', { name: 'Why Perga?', exact: true })).toBeVisible();
  const layer = document.querySelector<HTMLElement>('[data-nc-workspace-file-overlay]')!;
  expect(layer.closest('[data-nc-track-page]')).toBe(trackPage);
  expect(layer.scrollHeight).toBeLessThanOrEqual(layer.clientHeight);
  expect(trackPage.scrollTop).toBe(0);

  await waitFor(() => {
    expect(layer.querySelector('nav[aria-label="Outline"]')).not.toBeNull();
  });
  const secondDot = layer.querySelector<HTMLButtonElement>('nav[aria-label="Outline"] button[aria-label="Why Perga?"]');
  expect(secondDot).not.toBeNull();
  await userEvent.click(secondDot!);

  await waitFor(() => {
    const target = layer.querySelector<HTMLElement>('[data-nc-arrived]');
    expect(target?.textContent).toBe('Why Perga?');
  });
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(layer.scrollTop).toBe(0);
  expect(trackPage.scrollTop).toBe(0);

  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('region', { name: 'File docs/../README.md' })).not.toBeInTheDocument();
  expect(trackPage.scrollTop).toBe(0);
});
