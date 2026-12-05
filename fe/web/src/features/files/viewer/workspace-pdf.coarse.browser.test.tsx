import '../../../styles/entry.css';
import { cleanup, render, screen } from '@testing-library/react';
import { page } from 'vitest/browser';
import { expect, it, vi } from 'vitest';

import { pdfFixture } from '../../../../../tools/vitest/pdf-fixture.ts';
import { WorkspaceFileOverlay } from './public.tsx';

it('fits the PDF and controls within a coarse mobile overlay', async () => {
  await page.viewport(390, 760);
  expect(window.matchMedia('(pointer: coarse)').matches).toBe(true);
  const path = 'guide.pdf';
  const url = URL.createObjectURL(new Blob([pdfFixture(['Mobile page'])], { type: 'application/pdf' }));
  try {
    render(<div style={{ position: 'relative', inlineSize: '100%', blockSize: 650 }}>
      <WorkspaceFileOverlay wide path={path} files={{
        rawUrl: () => url,
        readFile: () => Promise.resolve({ path, text: '', size: 0, truncated: false }),
      }} onClose={vi.fn()} onQuoteSelection={vi.fn()} />
    </div>);
    const canvas = await screen.findByRole('img', { name: 'PDF page 1' }, { timeout: 5000 });
    const viewport = screen.getByRole('region', { name: path });
    expect(canvas.getBoundingClientRect().width).toBeGreaterThan(250);
    expect(canvas.getBoundingClientRect().right).toBeLessThanOrEqual(viewport.getBoundingClientRect().right);
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
    expect(screen.getByRole('textbox', { name: 'Page number' })).toHaveProperty('value', '1');
    expect(screen.queryByRole('button', { name: /^Comment/ })).toBeNull();
  } finally {
    cleanup();
    URL.revokeObjectURL(url);
  }
});
