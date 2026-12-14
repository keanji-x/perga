// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ActivityIndicator } from './public.tsx';

afterEach(cleanup);

/* `spoken` is the one way a surface with no owning control gives the verdict an accessible name;
   it is opt-in so the owning control naming it stays the default. */
describe('ActivityIndicator spoken', () => {
  it('renders the given text visually hidden after the marker, and only then', () => {
    const { container } = render(<ActivityIndicator state="working" spoken="Working" />);
    const marker = container.querySelector('[data-nc-activity="working"]');
    expect(marker).not.toBeNull();
    const spoken = screen.getByText('Working');
    expect(marker?.nextElementSibling).toBe(spoken);
    expect(spoken.getAttribute('data-nc-activity')).toBeNull();
    expect(spoken.getAttribute('aria-hidden')).toBeNull();
    expect(container.querySelectorAll('[data-nc-activity]')).toHaveLength(1);
  });

  it('renders one decorative variant, defaulting to the Agent arc only for working', () => {
    const { container } = render(<>
      <ActivityIndicator state="working" />
      <ActivityIndicator state="working" workingKind="flow" spoken="Flow running" />
      <ActivityIndicator state="working" workingKind="watch" spoken="Watching" />
      <ActivityIndicator state="unread" workingKind="flow" />
    </>);
    const marks = [...container.querySelectorAll('svg[data-nc-activity="working"][aria-hidden="true"]')];
    expect(marks.map(mark => mark.getAttribute('data-nc-working-kind'))).toEqual(['agent', 'flow', 'watch']);
    expect(marks[0].querySelector('path')).toBeTruthy();
    expect([...marks[1].querySelectorAll('circle')].map(dot => dot.getAttribute('cx'))).toEqual(['2.5', '8', '13.5']);
    expect(marks[2].querySelector('circle[fill="none"][stroke-width="1.45"]')).toBeTruthy();
    expect(container.querySelector('[data-nc-activity="unread"]')?.hasAttribute('data-nc-working-kind')).toBe(false);
    expect(screen.getByText('Watching').previousElementSibling).toBe(marks[2]);
  });

  it('says nothing by default', () => {
    const { container } = render(<ActivityIndicator state="working" />);
    expect(container.querySelector('[data-nc-activity="working"]')).not.toBeNull();
    expect(container.textContent).toBe('');
  });

  it('says nothing for quiet even when asked to', () => {
    const { container } = render(<ActivityIndicator state="quiet" spoken="Working" />);
    expect(container.innerHTML).toBe('');
  });
});
