import { fixtureTrack } from '../router/session-contract-fixture.ts';
import { expect,it,vi } from 'vitest';
import type { ApiTransportPort } from '../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { mentionSearchOf } from './mentions.ts';

it('retains templates when the other mention sources fail', async () => {
  const transport: ApiTransportPort = { send(request) {
    return Promise.resolve(request.path === '/api/v1/templates'
      ? { status: 200, statusText: 'OK', body: [{ id: 'deploy', title: 'Deploy', description: null, availability: { status: 'ready' }, tasks: [] }] }
      : { status: 500, statusText: 'Error', body: { error: 'unavailable' } });
  } };
  const search = mentionSearchOf(transport, createUnauthorizedChannel({ enqueue: task => task() }), 'area', null);
  expect((await search('deploy', new AbortController().signal)).map(item => item.kind)).toEqual(['template']);
});

it('queries only Memory for a Memory prefix and keeps Area and Global suggestions in server order', async () => {
  const send = vi.fn<ApiTransportPort['send']>().mockResolvedValue({ status: 200, statusText: 'OK', body: [
    { ref: 'area/pinned', scope: 'area', key: 'pinned', title: 'Area pinned', summary: '', pinned: true, insert: '@`memory:area/pinned`' },
    { ref: 'area/notes', scope: 'area', key: 'notes', title: 'Area notes', summary: '', pinned: false, insert: '@`memory:area/notes`' },
    { ref: 'global/pinned', scope: 'global', key: 'pinned', title: 'Global pinned', summary: '', pinned: true, insert: '@`memory:global/pinned`' },
  ] });
  const unauthorized = createUnauthorizedChannel({ enqueue: task => task() });
  const signal = new AbortController().signal;
  const search = mentionSearchOf({ send }, unauthorized, 'area', null);
  expect((await search('memory：pin', signal)).map(item => item.label)).toEqual(['Area pinned', 'Area notes', 'Global pinned']);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: '/api/v1/memory/mentions?areaId=area&q=pin', signal }));

  const sharedSearch = mentionSearchOf({ send }, unauthorized, 'area', null, undefined, false);
  expect(await sharedSearch('memory:', signal)).toEqual([]);
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps the selected Track ID in the message even when a namesake is outside the first eight results', async () => {
  const ids = ['trk_11111111111111111111111111111111', 'trk_22222222222222222222222222222222'];
  const tracks = [fixtureTrack(ids[0], { title: 'Release notes' }),
    ...Array.from({ length: 8 }, (_, n) => fixtureTrack('other' + n)),
    fixtureTrack(ids[1], { title: 'Release notes' })];
  const transport: ApiTransportPort = { send: () => Promise.resolve({ status: 200, statusText: 'OK', body: tracks }) };
  const search = mentionSearchOf(transport, createUnauthorizedChannel({ enqueue: task => task() }), 'daily-area', null);
  const signal = new AbortController().signal;
  const [first] = await search('/', signal);
  const [second] = await search('/' + ids[1], signal);
  expect(first.insert).toContain('perga://track/' + ids[0]);
  expect(second.insert).toContain('perga://track/' + ids[1]);
  expect(first.chip).not.toEqual(second.chip);
  expect(first.detail).not.toEqual(second.detail);
  expect((await search('/release', signal)).map(t => t.insert)).toEqual([first.insert, second.insert]);
});
