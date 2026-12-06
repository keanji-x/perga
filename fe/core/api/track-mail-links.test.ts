import { expect, it } from 'vitest';
import type { TrackMailLinkDto } from './generated/wire.js';
import {
  createTrackMailLinkOperation, decodePergaEventEnvelope, listTrackMailLinksOperation, revokeTrackMailLinkOperation,
} from './perga-v1.js';

const link = Object.freeze({
  id: 'mlink_1', trackId: 'track/1', label: 'Research', endpointPath: '/api/v1/mail-links/mlink_1',
  tokenPrefix: 'pgm_prefix', createdAtMs: 1000, lastUsedAtMs: null, revokedAtMs: null, messageCount: 2,
} satisfies TrackMailLinkDto);

it('decodes list, creation and revocation against the owner endpoints', () => {
  const list = listTrackMailLinksOperation('track/1');
  const create = createTrackMailLinkOperation('track/1', { label: 'Research' }, 'creation-key');
  const revoke = revokeTrackMailLinkOperation('track/1', 'link/1');
  expect(list).toMatchObject({ method: 'GET', path: '/api/v1/tracks/track%2F1/mail-links' });
  expect(create).toMatchObject({
    method: 'POST', path: list.path, body: { label: 'Research' },
    expectedStatuses: [201], headers: { 'Idempotency-Key': 'creation-key' },
  });
  expect(revoke).toMatchObject({ method: 'POST', path: '/api/v1/tracks/track%2F1/mail-links/link%2F1/revoke' });
  expect(revoke).not.toHaveProperty('body');

  const creation = { publicOrigin: 'https://perga.example', link, token: 'pgm_prefix-secret' };
  expect(create.responseSchema.parse(creation)).toEqual(creation);
  expect(create.responseSchema.safeParse({ ...creation, token: undefined }).success).toBe(false);
  expect(list.responseSchema.parse({ publicOrigin: null, links: [{ ...link, token: creation.token }] }))
    .toEqual({ publicOrigin: null, links: [link] });
  expect(list.responseSchema.safeParse({ links: [link] }).success).toBe(false);
  expect(revoke.responseSchema.parse({ ...link, lastUsedAtMs: 2000, revokedAtMs: 3000 }))
    .toEqual({ ...link, lastUsedAtMs: 2000, revokedAtMs: 3000 });
  expect(revoke.responseSchema.safeParse({ ...link, messageCount: '2' }).success).toBe(false);
});

it('keeps external metadata on mail events and still decodes historical internal mail', () => {
  const envelope = { eventId: 8, areaId: 'area', trackId: 'track', kind: 'mail.received', createdAtMs: 1 };
  const mail = { id: 'mail', fromTrackId: 'sender', toTrackId: 'track', summary: 'Hello', body: 'Details', createdAtMs: 1 };
  const external = { ...mail, mailLinkId: 'mlink_1', direction: 'external_in', senderLabel: 'Research assistant' };
  expect(decodePergaEventEnvelope({ ...envelope, payload: mail }))
    .toMatchObject({ status: 'ready', event: { payload: mail } });
  expect(decodePergaEventEnvelope({ ...envelope, payload: external }))
    .toMatchObject({ status: 'ready', event: { payload: external } });
});
