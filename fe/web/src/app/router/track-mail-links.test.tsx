import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { CreateTrackMailLinkRequest, TrackMailLinkDto } from '../../../../core/api/generated/wire.ts';
import { queryKeys } from '../providers/query-keys.ts';
import { renderDailyFixture } from './daily-planner-fixture.tsx';
import { fixtureReport, fixtureSnapshot, fixtureTrack } from './session-contract-fixture.ts';

const listPath = '/api/v1/tracks/project/mail-links';

function mountTrack({ areaId = 'project-area', shareScope }: { areaId?: string; shareScope?: unknown } = {}) {
  let link: TrackMailLinkDto | undefined;
  return renderDailyFixture({ initial: '/track/project', shareScope, reply: request => {
    if (request.path === '/api/v1/tracks/project') {
      const track = fixtureTrack('project', { areaId, title: 'Project evidence' });
      return { status: 200, statusText: 'OK', body: fixtureSnapshot(track, [], fixtureReport('# Project report')) };
    }
    if (request.path === listPath && request.method === 'GET') {
      return { status: 200, statusText: 'OK', body: { publicOrigin: null, links: link === undefined ? [] : [link] } };
    }
    if (request.path === listPath && request.method === 'POST') {
      const body = request.body as CreateTrackMailLinkRequest;
      const id = body.linkId ?? 'mlink_fallback';
      const token = body.token ?? 'pgm_fallback';
      link = {
        id, trackId: 'project', label: body.label ?? '',
        endpointPath: `/api/v1/mail-links/${id}`, tokenPrefix: token.slice(0, 10),
        createdAtMs: 1796480000000, lastUsedAtMs: null, revokedAtMs: null, messageCount: 0,
      };
      return { status: 201, statusText: 'Created', body: { publicOrigin: null, link, token } };
    }
    if (link !== undefined && request.path === `${listPath}/${link.id}/revoke` && request.method === 'POST') {
      link = { ...link, revokedAtMs: 1796482000000 };
      return { status: 200, statusText: 'OK', body: link };
    }
    return undefined;
  } });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('creates and copies a pre-generated mail link without retaining the token in Query caches and revokes in one click', async () => {
  const user = userEvent.setup();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  const { client, requests } = mountTrack();
  const more = await screen.findByRole('button', { name: /^Track actions for / });
  await user.click(more);
  await user.click(await screen.findByRole('menuitem', { name: 'New mail link' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'New mail link' }));
  await user.type(dialog.getByRole('textbox', { name: 'Label (optional)' }), 'Partner');
  await user.click(dialog.getByRole('button', { name: 'Create & copy' }));

  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: 'New mail link' })).toBeNull();
  });

  const post = requests.find(request => request.path === listPath && request.method === 'POST');
  const postBody = post?.body as CreateTrackMailLinkRequest | undefined;
  expect(postBody?.label).toBe('Partner');
  expect(postBody?.linkId).toMatch(/^mlink_[0-9a-f]{32}$/);
  expect(postBody?.token).toMatch(/^pgm_[A-Za-z0-9_-]{43}$/);
  expect(post?.headers?.['Idempotency-Key']).toBeTruthy();
  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText.mock.calls[0]?.[0]).toContain(postBody?.token ?? '');

  const key = queryKeys.trackMailLinks('project');
  await waitFor(() => {
    const cached = client.getQueryData(key);
    expect(JSON.stringify(cached)).not.toContain(postBody?.token ?? 'missing');
    const states = client.getMutationCache().getAll().map(mutation => mutation.state);
    expect(states.some(state => state.status === 'success')).toBe(true);
    expect(JSON.stringify(states)).not.toContain(postBody?.token ?? 'missing');
  });

  const panel = within(await screen.findByRole('region', { name: 'Mail links' }));
  await user.click(panel.getByRole('button', { name: 'Revoke Partner' }));
  await waitFor(() => {
    expect(screen.queryByRole('region', { name: 'Mail links' })).toBeNull();
  });
  expect(requests.filter(request => request.path.endsWith('/revoke'))).toMatchObject([
    { method: 'POST', path: `${listPath}/${postBody?.linkId}/revoke` },
  ]);
});

it.each([
  { areaId: 'sys_memory' },
  { areaId: 'sys_daily' },
  { shareScope: { trackId: 'project' } },
])('keeps mail link controls off system and shared Track routes (%j)', async options => {
  const { requests } = mountTrack(options);
  await screen.findAllByText('Project evidence', { exact: true });
  expect(screen.queryByRole('region', { name: 'Mail links' })).toBeNull();
  expect(requests.some(request => request.path === listPath)).toBe(false);
});
