// Settings › Planners with the production styles in a real browser (#1817): a long reason (a path in a
// fix hint) clamps to one line with an ellipsis without widening the pane, and reveals the full text on hover.
import { cleanup, render } from '@testing-library/react';
import { page, userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../styles/entry.css';

import type { ManagedProviderAvailability } from '../../../../core/domain/agent-providers.ts';
import { Dialog } from '../../ui/dialog/public.tsx';
import { PlannersPane } from './planners.tsx';
import { SettingsSurface } from './public.tsx';

afterEach(() => { cleanup(); document.body.replaceChildren(); delete document.documentElement.dataset.theme; });

const LOGGED_OUT = 'not logged in — run `claude /login` with '
  + 'CLAUDE_CONFIG_DIR=/home/owner/.local/share/perga/claude-planner/config-dir-for-the-dedicated-login';

const PROVIDERS: readonly ManagedProviderAvailability[] = [
  { availability: { provider: 'codex', status: 'ready', reason: null, version: null, authentication_method: null, authentication_notice: null, checked_at_ms: 1_760_000_000_000 }, accepts_unavailable_blank_track: true, capabilities: { managed_conversation: true, steer: true, images: true, manual_compact: true, history_replacement: true, requires_ready_availability: false } },
  { availability: { provider: 'claude', status: 'unavailable', reason: LOGGED_OUT, version: null, authentication_method: null, authentication_notice: null, checked_at_ms: 1_760_000_000_000 }, accepts_unavailable_blank_track: true, capabilities: { managed_conversation: true, steer: false, images: true, manual_compact: true, history_replacement: true, requires_ready_availability: true } },
];

describe('Settings Planners', () => {
  it('shows the selected Grok API key authentication alongside readiness', async () => {
    render(<PlannersPane providers={[{ ...PROVIDERS[0], availability: {
      provider: 'grok', status: 'ready', reason: null, authentication_notice: null,
      version: null, authentication_method: 'xai.api_key', checked_at_ms: 1,
    } }]} loadError={null} onRetryLoad={vi.fn()} onRecheck={vi.fn()}
      rechecking={false} recheckError={null} authenticationRecovery={null} />);
    await expect.element(page.getByRole('listitem').filter({ hasText: 'Grok' }).getByText('Authentication: xai.api_key')).toBeVisible();
    await expect.element(page.getByText('Ready', { exact: true })).toBeVisible();
    await page.screenshot({ path: '../../../../test-results/grok-api-key-auth.png' });
  });

  it('opens the clipped diagnostic on Tab and dismisses it on Escape inside the dialog', async () => {
    await page.viewport(1180, 720);
    const onClose = vi.fn();
    render(
      <Dialog purpose="form" origin={{ kind: 'surface-center' }} open title="Settings" onClose={onClose} hideTitleRow>
        <PlannersPane authenticationRecovery={null} providers={PROVIDERS} loadError={null}
          onRetryLoad={vi.fn()} onRecheck={vi.fn()} rechecking={false} recheckError={null} />
      </Dialog>,
    );
    const reason = page.getByRole('listitem').filter({ hasText: 'Claude' }).getByText(LOGGED_OUT);
    await expect.element(reason).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Recheck planners' })).toHaveFocus();
    await userEvent.tab();
    await expect.element(reason).toHaveFocus();
    const tooltip = page.getByRole('tooltip').filter({ hasText: LOGGED_OUT });
    await expect.element(tooltip).toBeVisible();
    await expect.element(reason).toHaveAttribute('aria-describedby');
    expect(tooltip.element().textContent).toBe(`${LOGGED_OUT} — A track can still be created; it runs once Claude is back.`);
    await userEvent.keyboard('{Escape}');
    await expect.element(tooltip).not.toBeInTheDocument();
    await expect.element(reason).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('stacks the sign-in recovery control below the description in the dark mobile pane', async () => {
    await page.viewport(390, 844);
    document.documentElement.dataset.theme = 'dark';
    const onRetry = vi.fn();
    const notice = { kind: 'sign_in_required', text: 'Sign in on the server.', revision: '7' } as const;
    render(
      <SettingsSurface presentation="mobile-detail" section="planners" onSelectSection={vi.fn()}>
        <PlannersPane providers={[{ ...PROVIDERS[1], availability: {
          ...PROVIDERS[1].availability, authentication_notice: notice,
        } }]} loadError={null} onRetryLoad={vi.fn()} onRecheck={vi.fn()} rechecking={false} recheckError={null}
          authenticationRecovery={{ provider: 'claude', pending: false, error: null, notices: [], onRetry, onOpenConversation: vi.fn() }} />
      </SettingsSurface>,
    );
    const button = page.getByRole('button', { name: 'Retry queued messages after server sign-in' });
    await expect.element(button).toBeVisible();
    const rect = button.element().getBoundingClientRect();
    expect(rect.top).toBeGreaterThan(page.getByText(notice.text).element().getBoundingClientRect().bottom);
    expect(rect.right).toBeLessThanOrEqual(390);
    await button.click();
    expect(onRetry).toHaveBeenCalledExactlyOnceWith('7');
  });

  it('puts the diagnostic ahead of the installed version across the full mobile row width', async () => {
    await page.viewport(390, 844);
    const reason = 'not logged in';
    render(
      <SettingsSurface presentation="mobile-detail" section="planners" onSelectSection={vi.fn()}>
        <PlannersPane providers={[{ ...PROVIDERS[1], availability: {
          ...PROVIDERS[1].availability, provider: 'acp:antigravity', status: 'unavailable', version: '1.5.20', reason,
        } }]} loadError={null} onRetryLoad={vi.fn()} onRecheck={vi.fn()} rechecking={false} recheckError={null}
          authenticationRecovery={null} />
      </SettingsSurface>,
    );
    const row = page.getByRole('listitem').filter({ hasText: 'Antigravity (agy)' });
    const detail = row.getByText(/not logged in/);
    await expect.element(detail).toBeVisible();
    expect(detail.element().textContent).toMatch(/^not logged in — .* · 1\.5\.20$/);
    const statusText = row.getByText('Unavailable', { exact: true }).element();
    const status = statusText.closest('[data-nc-status-tone]')!.getBoundingClientRect();
    const name = row.getByText('Antigravity (agy)', { exact: true }).element().getBoundingClientRect();
    const line = detail.element().getBoundingClientRect();
    expect(name.right).toBeLessThan(status.left);
    expect(line.top).toBeGreaterThanOrEqual(status.bottom);
    expect(line.right).toBeCloseTo(row.element().getBoundingClientRect().right, 0);
    const leadingText = document.createRange();
    leadingText.setStart(detail.element().firstChild!, 0);
    leadingText.setEnd(detail.element().firstChild!, reason.length);
    expect(leadingText.getBoundingClientRect().right).toBeLessThan(line.right);
  });

  for (const [presentation, width, height] of [['desktop', 1180, 720], ['mobile-detail', 390, 844]] as const) {
    it(`clamps a long reason to one line without widening the ${presentation} pane and reveals it on hover`, async () => {
      await page.viewport(width, height);
      render(
        <SettingsSurface presentation={presentation} section="planners" onSelectSection={vi.fn()}>
          <PlannersPane authenticationRecovery={null} providers={PROVIDERS} loadError={null}
            onRetryLoad={vi.fn()} onRecheck={vi.fn()}
            rechecking={false} recheckError={null} />
        </SettingsSurface>,
      );
      const reasonLocator = page.getByRole('listitem').filter({ hasText: 'Claude' }).getByText(LOGGED_OUT);
      await expect.element(reasonLocator).toBeVisible();
      await expect.element(page.getByText('Unavailable')).toBeVisible();
      await expect.element(page.getByText('Ready')).toBeVisible();
      await expect.element(page.getByRole('button', { name: 'Recheck planners' })).toBeVisible();
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      const reason = reasonLocator.element();
      expect(reason.getBoundingClientRect().right).toBeLessThanOrEqual(width);
      expect(reason.scrollWidth).toBeGreaterThan(reason.clientWidth);
      await reasonLocator.hover();
      await expect.element(page.getByRole('tooltip')).toHaveTextContent(LOGGED_OUT);
      await expect.element(reasonLocator).toHaveAttribute('aria-describedby');
      await page.screenshot({ path: `../../../../test-results/settings-planners-${presentation}.png` });
    });
  }
});
