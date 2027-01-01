import { Fragment, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ReportDocumentDto } from '../../../../../core/api/perga-v1.ts';
import type { ApiTransportPort } from '../../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../../core/api/unauthorized.ts';
import { readFailureOf, readFailureText } from '../../../../../core/domain/read-failure.ts';
import { useTrackReportCache } from '../../router/track-view-state.tsx';
import { useReportPreparation } from '../../../features/report/document/resource.ts';
import { type ReportPreparationPort, hasVisibleProse } from '../../../features/report/document/preparation.ts';
import { PreparedProseBlock } from '../../../features/report/document/public.tsx';
import { ErrorBox } from '../../../ui/error-box/public.tsx';
import { PreviewSummary } from '../../../ui/hover-preview/public.tsx';
import { LoadingStatus } from '../../../ui/loading-status/public.tsx';
import { trackDetailQueryOptions } from '../../providers/track-queries.ts';

/** Shares the Track route's cache and update invalidation for the life of the preview. */
export function SidebarTrackReportPreview({ trackId, transport, unauthorized, prepareReport, onOpen }: Readonly<{
  trackId: string;
  prepareReport: ReportPreparationPort;
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  onOpen: () => void;
}>) {
  const query = useQuery(trackDetailQueryOptions(transport, trackId, unauthorized));
  return <PreviewSummary metadata="Report" footer={<button type="button" onClick={onOpen}>Open report</button>}>
    {query.data !== undefined ? <ReportText trackId={trackId} prepareReport={prepareReport} document={query.data.report} /> : query.isError
      ? <ErrorBox message={readFailureText(readFailureOf(query.error), 'Could not load report.')}
        pending={query.isFetching} onRetry={() => { void query.refetch(); }} />
      : <LoadingStatus>Loading report…</LoadingStatus>}
  </PreviewSummary>;
}

function ReportText({ trackId, document, prepareReport }: Readonly<{
  trackId: string; document: ReportDocumentDto; prepareReport: ReportPreparationPort;
}>) {
  const cache = useTrackReportCache();
  const source = useMemo(() => cache.documentSource(document), [cache, document]);
  const resource = useReportPreparation(trackId, source, cache, prepareReport, true);
  if (resource.status === 'failed') return <ErrorBox message="Could not load report." onRetry={resource.retry} />;
  if (resource.status !== 'ready') return <LoadingStatus>Loading report…</LoadingStatus>;
  const prepared = resource.candidate.preparation;
  if (prepared.kind === 'blocks') {
    const prose = prepared.blocks.flatMap((slot) => {
      const heading = slot.sectionHeading !== null && hasVisibleProse(slot.sectionHeading.prose)
        ? <PreparedProseBlock prepared={slot.sectionHeading.prose} density="compact" destinationMode="inert" /> : null;
      const body = hasVisibleProse(slot.prose)
        ? <PreparedProseBlock prepared={slot.prose} density="compact" destinationMode="inert" /> : null;
      return heading === null && body === null ? [] : [<Fragment key={slot.block.id}>{heading}{body}</Fragment>];
    });
    if (prose.length > 0) return prose;
    if (prepared.previewFallback) return <PreparedProseBlock prepared={prepared.previewFallback} density="compact" destinationMode="inert" />;
  }
  if (prepared.kind === 'legacy' && hasVisibleProse(prepared.prose)) {
    return <PreparedProseBlock prepared={prepared.prose} density="compact" destinationMode="inert" />;
  }
  return <p>No report text yet.</p>;
}
