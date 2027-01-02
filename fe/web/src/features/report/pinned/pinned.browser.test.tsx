import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import '../../../styles/entry.css';
import { ReportDocument } from '../document/public.tsx';
import { readTrackReportPayload } from '../../../../../core/domain/report.ts';

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
});

it.each(['light', 'dark'])('renders read-only pinned Markdown with icon-only header and folding in %s mode', async theme => {
  document.documentElement.dataset.theme = theme;
  const empty = render(<ReportDocument report={readTrackReportPayload({ pinnedMarkdown: '', pinnedRev: 0 })} empty={null} />);
  expect(page.getByRole('region', { name: 'Pinned context' }).query()).toBeNull();
  empty.unmount();

  const markdown = '# Heading inside pin\n\n- **Review** `docs` before merging';
  render(<ReportDocument report={readTrackReportPayload({ pinnedMarkdown: markdown, pinnedRev: 2 })} empty={null} />);
  const zone = page.getByRole('region', { name: 'Pinned context' });
  const toggle = zone.getByRole('button', { name: 'Collapse pinned context' });
  await expect.element(toggle).toBeVisible();
  expect(zone.element().textContent).not.toContain('Pinned to context');
  expect(zone.element().textContent).not.toContain('Edit');
  expect(zone.element().textContent).not.toContain('Collapse');
  await expect.element(zone.getByRole('listitem')).toBeVisible();
  expect(zone.element().querySelector('strong')?.textContent).toBe('Review');
  expect(zone.element().querySelector('code')?.textContent).toBe('docs');
  expect(getComputedStyle(zone.element()).borderInlineStartWidth).toBe('2px');
  expect(zone.element().scrollWidth).toBeLessThanOrEqual(zone.element().clientWidth);

  const headingSize = Number.parseFloat(getComputedStyle(zone.getByRole('heading', { name: 'Heading inside pin' }).element()).fontSize);
  expect(headingSize).toBeLessThanOrEqual(15);

  await toggle.click();
  await expect.element(zone.getByRole('button', { name: 'Expand pinned context' })).toBeVisible();
  expect(zone.element().querySelector('strong')).toBeNull();
  await expect.element(zone.getByText('Review docs before merging')).toBeVisible();

  await zone.getByRole('button', { name: 'Expand pinned context' }).click();
  await expect.element(zone.getByRole('listitem')).toBeVisible();
});
