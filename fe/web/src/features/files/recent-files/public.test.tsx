// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RecentFiles } from './public.tsx';

afterEach(cleanup);

describe('RecentFiles', () => {
  it('omits the module until a file has been opened', () => {
    const { container } = render(<RecentFiles paths={[]} onOpen={vi.fn()} />);
    expect(container.childElementCount).toBe(0);
  });

  it('shows only the basename, while the full path still identifies the control', async () => {
    const onOpen = vi.fn();
    render(<RecentFiles paths={['src/app/main.ts', 'README.md']} onOpen={onOpen} />);
    const heading = screen.getByRole('heading', { name: 'Recent files' });
    expect(heading.querySelector('svg')).not.toBeNull();
    expect(heading.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByText('main.ts')).toBeTruthy();
    expect(screen.queryByText('src/app/main.ts')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Open src/app/main.ts' }));
    expect(onOpen).toHaveBeenCalledWith('src/app/main.ts');
  });

  it('shows the shortest distinguishing prefix for duplicate basenames in inline and panel lists', async () => {
    const onOpen = vi.fn();
    render(
      <RecentFiles
        inline
        paths={[
          'runs/v3605/tracking.md',
          'runs/v3606/tracking.md',
          'docs/a/notes/research-notes.md',
          'docs/b/notes/research-notes.md',
          'docs/15-raw-material-research-notes.md',
        ]}
        onOpen={onOpen}
      />,
    );

    const first = screen.getByRole('button', { name: 'Open runs/v3605/tracking.md' });
    const second = screen.getByRole('button', { name: 'Open runs/v3606/tracking.md' });
    const third = screen.getByRole('button', { name: 'Open docs/a/notes/research-notes.md' });
    const fourth = screen.getByRole('button', { name: 'Open docs/b/notes/research-notes.md' });
    const unique = screen.getByRole('button', { name: 'Open docs/15-raw-material-research-notes.md' });

    expect(first.textContent).toBe('v3605/tracking.mdRecent');
    expect(second.textContent).toBe('v3606/tracking.mdRecent');
    expect(third.textContent).toBe('a/notes/research-notes.mdRecent');
    expect(fourth.textContent).toBe('b/notes/research-notes.mdRecent');
    expect(unique.textContent).toBe('15-raw-material-research-notes.mdRecent');

    await userEvent.click(second);
    expect(onOpen).toHaveBeenCalledWith('runs/v3606/tracking.md');

    cleanup();
    render(<RecentFiles paths={['tracking.md', 'archive/tracking.md']} onOpen={onOpen} />);
    expect(screen.getByRole('button', { name: 'Open tracking.md' }).textContent).toBe('tracking.md');
    expect(screen.getByRole('button', { name: 'Open archive/tracking.md' }).textContent).toBe('archive/tracking.md');
  });

  it('trims long shared directory starts for colliding sibling runs', () => {
    render(
      <RecentFiles
        inline
        paths={[
          'runs/experiment-machine-learning-evaluation-3605/tracking.md',
          'runs/experiment-machine-learning-evaluation-3606/tracking.md',
          'runs/20261229-181401/notes.md',
          'runs/20261229-181402/notes.md',
        ]}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Open runs/experiment-machine-learning-evaluation-3605/tracking.md' }).textContent)
      .toBe('…3605/tracking.mdRecent');
    expect(screen.getByRole('button', { name: 'Open runs/experiment-machine-learning-evaluation-3606/tracking.md' }).textContent)
      .toBe('…3606/tracking.mdRecent');
    expect(screen.getByRole('button', { name: 'Open runs/20261229-181401/notes.md' }).textContent)
      .toBe('…181401/notes.mdRecent');
    expect(screen.getByRole('button', { name: 'Open runs/20261229-181402/notes.md' }).textContent)
      .toBe('…181402/notes.mdRecent');
  });
});
