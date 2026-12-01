// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Icon, type IconName } from './public.tsx';

afterEach(cleanup);

const names: readonly IconName[] = [
  'chevron-left', 'chevron-right', 'panel-left', 'arrow-left', 'arrow-up', 'plus', 'close', 'delete',
  'agent', 'claude', 'codex', 'terminal', 'settings', 'tools', 'tasks', 'pin', 'edit', 'undo', 'return', 'refresh',
  'chat', 'folder', 'file', 'calendar', 'share', 'link', 'copy', 'check', 'check-all', 'fullscreen',
];

describe('Icon', () => {
  it.each(names)('renders the %s stroked SVG', (name) => {
    const { container } = render(<Icon name={name} />);
    const svg = container.querySelector('svg');
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute('stroke-width')).toBe('1.5');
  });

  it('uses distinct CSS classes for the default md and sm sizes', () => {
    const { container } = render(<><Icon name="plus" /><Icon name="plus" size="sm" /></>);
    const [md, sm] = container.querySelectorAll('svg');
    expect(md.getAttribute('class')).not.toBe(sm.getAttribute('class'));
  });

  it.each(names)('keeps %s in the common coordinate system without per-icon transforms', (name) => {
    const { container } = render(<Icon name={name} />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.querySelector('[transform]')).toBeNull();
    expect(svg.getAttribute('fill')).toBe('none');
    expect(svg.getAttribute('stroke-linecap')).toBe('round');
    expect(svg.getAttribute('stroke-linejoin')).toBe('round');
  });
});
