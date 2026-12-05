/* Full-stylesheet browser verification for NewTrackForm's expanded auto-grow ceiling. */
import '../../../styles/entry.css';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';

import { NewTrackForm } from './public.tsx';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

it('auto-grows long track instructions beyond 8 lines and caps cleanly within 42dvh', async () => {
  await page.viewport(1280, 900);
  const twelveLines = Array.from({ length: 12 }, (_, index) => `Goal ${index + 1}`).join('\n');
  const thirtyLines = Array.from({ length: 30 }, (_, index) => `Goal ${index + 1}`).join('\n');
  render(
    <NewTrackForm
      area={{ id: 'work', name: 'Work' }}
      submitting={false}
      error={null}
      initialCwd={null}
      initialDraft={{ message: twelveLines, cwd: '' }}
      listDirectory={vi.fn(() => Promise.resolve({ path: '/', parent: null, entries: [] }))}
      onSubmit={vi.fn()}
    />,
  );
  const field = screen.getByLabelText('What this track should do');
  await expect.poll(() => field.clientHeight).toBeGreaterThan(200);
  expect(field.scrollHeight).toBeLessThanOrEqual(field.clientHeight + 2);

  cleanup();
  render(
    <NewTrackForm
      area={{ id: 'work', name: 'Work' }}
      submitting={false}
      error={null}
      initialCwd={null}
      initialDraft={{ message: thirtyLines, cwd: '' }}
      listDirectory={vi.fn(() => Promise.resolve({ path: '/', parent: null, entries: [] }))}
      onSubmit={vi.fn()}
    />,
  );
  const longField = screen.getByLabelText('What this track should do');
  await expect.poll(() => longField.scrollHeight > longField.clientHeight + 2).toBe(true);
  expect(longField.clientHeight).toBeLessThanOrEqual(360);
});
