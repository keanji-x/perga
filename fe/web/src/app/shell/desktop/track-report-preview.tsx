import { Fragment, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ReportDocumentDto } from '../../../../../core/api/perga-v1.ts';
import type { ApiTransportPort } from '../../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../../core/api/unauthorized.ts';
import { readFailureOf, readFailureText } from '../../../../../core/domain/read-failure.ts';
import { readReportDocument } from '../../../../../core/domain/report.ts';
import { prepareReportDocument, type PreparedProse } from '../../../features/report/document/preparation.ts';
import { PreparedProseBlock, ProseBlock } from '../../../features/report/document/public.tsx';
import { ErrorBox } from '../../../ui/error-box/public.tsx';
import { PreviewSummary } from '../../../ui/hover-preview/public.tsx';
import { LoadingStatus } from '../../../ui/loading-status/public.tsx';
import { trackDetailQueryOptions } from '../../providers/track-queries.ts';

/** Shares the Track route's cache and update invalidation for the life of the preview. */
export function SidebarTrackReportPreview({ trackId, transport, unauthorized, onOpen }: Readonly<{
  trackId: string;
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  onOpen: () => void;
}>) {
  const query = useQuery(trackDetailQueryOptions(transport, trackId, unauthorized));
  return <PreviewSummary metadata="Report" footer={<button type="button" onClick={onOpen}>Open report</button>}>
    {query.data !== undefined ? <ReportText document={query.data.report} /> : query.isError
      ? <ErrorBox message={readFailureText(readFailureOf(query.error), 'Could not load report.')}
        pending={query.isFetching} onRetry={() => { void query.refetch(); }} />
      : <LoadingStatus>Loading report…</LoadingStatus>}
  </PreviewSummary>;
}

function hasVisibleProse(prose: PreparedProse | null): prose is PreparedProse {
  return prose !== null && (prose.result.status === 'failed' || prose.result.ast.children.length > 0);
}

function ReportText({ document }: Readonly<{ document: ReportDocumentDto }>) {
  const prepared = useMemo(() => prepareReportDocument(readReportDocument(document)), [document]);
  if (prepared.kind === 'blocks') {
    const prose = prepared.blocks.flatMap((slot) => {
      const heading = slot.sectionHeading !== null && hasVisibleProse(slot.sectionHeading.prose)
        ? <PreparedProseBlock prepared={slot.sectionHeading.prose} density="compact" destinationMode="inert" /> : null;
      const body = hasVisibleProse(slot.prose)
        ? <PreparedProseBlock prepared={slot.prose} density="compact" destinationMode="inert" /> : null;
      return heading === null && body === null ? [] : [<Fragment key={slot.block.id}>{heading}{body}</Fragment>];
    });
    if (prose.length > 0) return prose;
    const fallback = prepared.report.body || prepared.report.summary;
    return fallback ? <ProseBlock markdown={fallback} blockId={null} density="compact" destinationMode="inert" /> : <p>No report text yet.</p>;
  }
  if (prepared.kind === 'legacy' && hasVisibleProse(prepared.prose)) {
    return <PreparedProseBlock prepared={prepared.prose} density="compact" destinationMode="inert" />;
  }
  return <p>No report text yet.</p>;
}
