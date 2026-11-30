import { useQuery } from '@tanstack/react-query';
import type { ReportDocumentDto } from '../../../../../core/api/perga-v1.ts';
import type { ApiTransportPort } from '../../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../../core/api/unauthorized.ts';
import { readFailureOf, readFailureText } from '../../../../../core/domain/read-failure.ts';
import { readReportDocument } from '../../../../../core/domain/report.ts';
import { ProseBlock } from '../../../features/report/document/public.tsx';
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

function ReportText({ document }: Readonly<{ document: ReportDocumentDto }>) {
  const report = readReportDocument(document);
  const prose = report?.blocks?.flatMap(block => block.kind === 'prose' && block.payload.markdown.trim() !== ''
    ? <ProseBlock key={block.id} markdown={block.payload.markdown} blockId={null} density="compact" destinationMode="inert" /> : []) ?? [];
  if (prose.length > 0) return prose;
  const text = report?.body || report?.summary;
  return text ? <ProseBlock markdown={text} blockId={null} density="compact" destinationMode="inert" /> : <p>No report text yet.</p>;
}
