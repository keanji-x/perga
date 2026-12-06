import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { trackUpdatedPayloadSchema } from '../../../../core/api/perga-v1.ts';
import { templateViewsProjectionSchema } from '../../../../core/domain/report-widget.ts';
import { trackViews } from '../../../../core/events/query-keys.ts';
import { ProseBlock } from '../../features/report/document/public.tsx';
import '../../styles/entry.css';
import { EventStream, type EventStreamSink } from '../../systems/events/event-stream.ts';
import { EventBridge } from './event-bridge.tsx';

afterEach(cleanup);

it('refreshes a derived mount and its open popover after transitive Track events', async () => {
  const client = new QueryClient();
  const mount = { name: 'market', sourceTrackId: 'portfolio', sourceTitle: 'Portfolio', source: 'val', status: 'ready',
    sourceClosed: true, dataRev: 1, computeRev: 3 };
  const sourceTrackIds = ['hub', 'portfolio'];
  let latest: unknown = {
    sourceTrackIds, mounts: [mount],
    refs: { market: { last: 42, _meta: { updatedAt: '2026-12-05T10:00:00Z', source: 'Quote feed' } } },
  };
  let sink: EventStreamSink | undefined;
  const stream = EventStream.create('ws://example.test', {
    start: (_configuration, _url, events) => { sink = events; },
    stop: () => { sink = undefined; },
  });
  const cursor = { read: () => null, adopt: () => undefined, clear: () => undefined, write: () => undefined };

  function MountedReport() {
    const { data } = useQuery({
      queryKey: trackViews('child'),
      queryFn: () => Promise.resolve(templateViewsProjectionSchema.parse(latest)),
      staleTime: Infinity,
    });
    return <ProseBlock markdown="[Quote](perga://ref/market/last?fmt=currency:USD)" blockId={null} templateViews={data} />;
  }

  render(<QueryClientProvider client={client}>
    <EventBridge client={client} stream={stream} syncEventVersion={1} dbInstanceId="db" cursor={cursor} />
    <MountedReport />
  </QueryClientProvider>);
  await userEvent.click(await screen.findByRole('button', { name: 'Quote: $42.00' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Quote' }));
  expect(dialog.getByText('Portfolio')).toBeTruthy();
  expect(dialog.getByText('Data revision').nextElementSibling?.textContent).toBe('1');
  expect(dialog.getByText('Compute revision').nextElementSibling?.textContent).toBe('3');
  expect(dialog.getByText('2026-12-05T10:00:00Z')).toBeTruthy();
  expect(dialog.getByText('Quote feed')).toBeTruthy();

  latest = { sourceTrackIds, mounts: [mount], refs: { market: { last: 61 } } };
  if (sink === undefined) throw new Error('Report event stream did not start');
  const data = trackUpdatedPayloadSchema.parse({ id: 'hub', areaId: 'source-area', createdAtMs: 0, updatedAtMs: 1 });
  sink.frame({ type: 'event', event: { ev: 'track.updated', data },
    meta: { id: 1, eventVersion: 1 } });
  await screen.findByRole('button', { name: 'Quote: $61.00' });
  expect(dialog.getByText('Data revision').nextElementSibling?.textContent).toBe('1');
  expect(dialog.getByText('Compute revision').nextElementSibling?.textContent).toBe('3');
  expect(dialog.getByText('Raw value').nextElementSibling?.textContent).toBe('61');
  expect(dialog.getByText('Source Track closed')).toBeTruthy();

  latest = { sourceTrackIds: ['portfolio'], mounts: [{ ...mount, status: 'missing_track',
    diagnostic: "Mounted Track 'portfolio' was not found." }], refs: {} };
  sink.frame({ type: 'event', event: { ev: 'track.deleted', data: { id: 'portfolio', area_id: 'source-area' } },
    meta: { id: 2, eventVersion: 1 } });
  await screen.findByRole('button', { name: 'Quote: unavailable' });
  expect(dialog.getByText("Mounted Track 'portfolio' was not found.")).toBeTruthy();
});
