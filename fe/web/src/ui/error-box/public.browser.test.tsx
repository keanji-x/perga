import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../styles/entry.css';
import { ErrorBox } from './public.tsx';

afterEach(cleanup);

describe('ErrorBox browser styles', () => {
  it('uses an editorial rule and aligns the quiet Retry control to the end', () => {
    const onRetry = vi.fn();
    const { getByRole, getByText } = render(<ErrorBox message="Unavailable" onRetry={onRetry} />);
    const alert = getByRole('alert');
    const style = getComputedStyle(alert);
    const probe = document.createElement('span');
    probe.style.color = 'var(--error)';
    probe.style.backgroundColor = 'var(--surface-companion)';
    alert.append(probe);
    expect(style.backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
    expect(style.borderInlineStartColor).toBe(getComputedStyle(probe).color);
    expect(style.borderInlineStartStyle).toBe('solid');
    expect(style.borderInlineStartWidth).toBe(style.getPropertyValue('--rule-h').trim());
    expect(style.borderInlineEndWidth).toBe('0px');
    expect(style.borderBlockStartWidth).toBe('0px');
    expect(style.borderBlockEndWidth).toBe('0px');
    probe.remove();

    const retry = getByRole('button', { name: 'Retry' });
    expect(retry.getAttribute('data-nc-action')).toBe('tertiary');
    expect(retry.getBoundingClientRect().left).toBeGreaterThan(getByText('Unavailable').getBoundingClientRect().right);
    expect(alert.getBoundingClientRect().right - retry.getBoundingClientRect().right).toBeCloseTo(parseFloat(style.paddingInlineEnd));
    retry.click();
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
