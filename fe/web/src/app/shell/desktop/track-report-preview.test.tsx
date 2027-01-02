import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ReportDocumentDto, TrackAggregateSnapshotDto } from '../../../../../core/api/perga-v1.ts';
import type { ApiTransportPort } from '../../../../../core/api/types.ts';
import { createUnauthorizedChannel } from '../../../../../core/api/unauthorized.ts';
import { queryKeys } from '../../providers/query-keys.ts';
import { TrackViewProvider } from '../../router/track-view-state.tsx';
import { prepareReportDocument } from '../../../features/report/document/preparation.ts';
import { SidebarTrackReportPreview } from './track-report-preview.tsx';

afterEach(() => { cleanup(); });

function snapshot(report: ReportDocumentDto): TrackAggregateSnapshotDto {
  return { report } as TrackAggregateSnapshotDto;
}

const idleTransport: ApiTransportPort = {
  send: () => new Promise(() => undefined),
};

it('renders sectionH1 headings without DOM ids and keeps exact heading order across report refreshes with colliding block suffixes', async () => {
  const trackId = 'trk_preview';
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const initial: ReportDocumentDto = {
    pinnedMarkdown: '', pinnedRev: 0,
    docRev: 1,
    summary: '',
    leadingComment: '',
    blocks: [
      { id: 'x', kind: 'prose', rev: 1, sectionH1: 'Alpha', markdown: 'First body.', payload: null },
      { id: 'x-section', kind: 'prose', rev: 1, sectionH1: 'Alpha', markdown: 'Second body.', payload: null },
    ],
  };
  client.setQueryData(queryKeys.trackDetail(trackId), snapshot(initial));

  const { container } = render(
    <QueryClientProvider client={client}>
      <TrackViewProvider><SidebarTrackReportPreview prepareReport={prepareReportDocument}
        trackId={trackId}
        transport={idleTransport}
        unauthorized={createUnauthorizedChannel({ enqueue: task => queueMicrotask(task) })}
        onOpen={vi.fn()}
      /></TrackViewProvider>
    </QueryClientProvider>,
  );

  await waitFor(() => expect([...container.querySelectorAll('h2')].map(el => el.textContent)).toEqual(['Alpha']));
  expect(container.querySelectorAll('[id]')).toHaveLength(0);

  const refreshed: ReportDocumentDto = {
    pinnedMarkdown: '', pinnedRev: 0,
    docRev: 2,
    summary: '',
    leadingComment: '',
    blocks: [
      { id: 'b_new', kind: 'prose', rev: 1, sectionH1: 'New', markdown: 'Prepended.', payload: null },
      { id: 'x', kind: 'prose', rev: 1, sectionH1: 'Alpha', markdown: 'First body.', payload: null },
      { id: 'x-section', kind: 'prose', rev: 1, sectionH1: 'Alpha', markdown: 'Second body.', payload: null },
    ],
  };
  act(() => {
    client.setQueryData(queryKeys.trackDetail(trackId), snapshot(refreshed));
  });

  await waitFor(() => {
    expect([...container.querySelectorAll('h2')].map(el => el.textContent)).toEqual(['New', 'Alpha']);
  });
  expect(container.querySelectorAll('[id]')).toHaveLength(0);
});
