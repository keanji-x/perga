import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { TrackAggregateSnapshotDto } from "../../../../core/api/perga-v1.ts";
import { EmptyState } from '../../ui/empty-state/public.tsx';
import { Icon } from '../../ui/icon/public.tsx';

import type { ApiTransportPort } from '../../../../core/api/types.ts';
import type { UnauthorizedChannel } from '../../../../core/api/unauthorized.ts';
import { readFailureOf,readFailureText } from '../../../../core/domain/read-failure.ts';
import type { ReportFileLinkTarget } from '../../../../core/domain/report-file.ts';
import type { ReportSourceLinkTarget } from '../../../../core/domain/report-source.ts';
import { readReportDocument,type ReportLinkTarget,type SessionLinkTarget,type TrackReport } from '../../../../core/domain/report.ts';
import { toTrack,} from '../../../../core/domain/track.ts';
import { ReportDocument } from '../../features/report/document/public.tsx';
import { ErrorBox } from '../../ui/error-box/public.tsx';
import { LoadingStatus } from '../../ui/loading-status/public.tsx';
import { createTrackWorkspaceFilesPort } from '../providers/directory.ts';
import { trackDetailQueryOptions } from '../providers/track-queries.ts';
import { ReportSourcePreview } from './report-source.tsx';
import { useTrackTemplateViews } from './report-views.ts';
import { SessionReferencePreview } from './session-reference.tsx';

type Navigation = Readonly<{
  onOpenLink: (target: ReportLinkTarget) => void;
  onOpenSessionLink?: (target: SessionLinkTarget) => void;
  onOpenSource: (trackId: string, target: ReportSourceLinkTarget) => void;
  onOpenFile: (trackId: string, target: ReportFileLinkTarget) => void;
}>;

/** Mounted only while hovering. Reuse the route's authenticated query, decoder and
 * document renderer; each nested file/source remains scoped to its owning Track. */
export function ReportReferencePreview({ transport, unauthorized, target, ...navigation }: Navigation & Readonly<{
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  target: ReportLinkTarget;
}>) {
  const query = useQuery(trackDetailQueryOptions(transport, target.trackId, unauthorized));
  if (query.data !== undefined) {
    const report = readReportDocument(query.data.report);
    const flowNodeId = target.blockId?.startsWith('flow:') ? target.blockId.slice('flow:'.length) : null;
    const allowAutoFlow = target.blockId === null;
    if (flowNodeId === null && !allowAutoFlow && report === null) return <EmptyReportReference />;
    const block = report?.blocks?.find(candidate => candidate.id === target.blockId);
    if (flowNodeId === null && !allowAutoFlow && block === undefined) return <p>The referenced section could not be found in this report.</p>;
    return <ReferenceDocument transport={transport} unauthorized={unauthorized} target={target}
      detail={query.data} report={block === undefined ? report
        : { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [block] }} allowAutoFlow={allowAutoFlow} flowNodeId={flowNodeId} {...navigation} />;
  }
  if (query.isError) return <ErrorBox message={readFailureText(readFailureOf(query.error), 'Could not load report.')}
    onRetry={() => { void query.refetch(); }} />;
  return <LoadingStatus>Loading report…</LoadingStatus>;
}

function ReferenceDocument({ transport, unauthorized, target, detail, report: referencedReport, allowAutoFlow, flowNodeId, onOpenLink, onOpenSessionLink, onOpenSource, onOpenFile }: Navigation & Readonly<{
  transport: ApiTransportPort;
  unauthorized: UnauthorizedChannel;
  target: ReportLinkTarget;
  detail: TrackAggregateSnapshotDto;
  report: TrackReport | null;
  allowAutoFlow: boolean;
  flowNodeId: string | null;
}>) {
  const queryClient = useQueryClient();
  const files = useMemo(() => createTrackWorkspaceFilesPort(transport, unauthorized, target.trackId, queryClient),
    [transport, unauthorized, target.trackId, queryClient]);
  const hasWidget = referencedReport?.blocks?.some((block) => block.kind === 'widget') ?? false;
  const templateViews = useTrackTemplateViews(transport, target.trackId, unauthorized, hasWidget || allowAutoFlow || flowNodeId !== null);
  const flow = templateViews?.status === 'ready' ? templateViews.projection.flow : null;
  if (flowNodeId !== null) {
    if (templateViews?.status === 'loading') return <LoadingStatus>Loading Flow…</LoadingStatus>;
    if (templateViews?.status === 'error') return <p>{templateViews.message}</p>;
    const node = flow?.nodes.find(candidate => candidate.id === flowNodeId)
      ?? flow?.archived.find(candidate => candidate.id === flowNodeId);
    return node === undefined ? <p>The referenced Flow node could not be found.</p>
      : <><h3>{node.title}</h3>{node.outcomeSummary && <p>{node.outcomeSummary}</p>}</>;
  }
  const hasFlowContent = flow != null && (flow.nodes.length > 0 || flow.archived.length > 0);
  if (referencedReport === null && !hasFlowContent) return <EmptyReportReference />;

  const report = referencedReport ?? { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '', blocks: [] };
  return <ReportDocument report={report} allowAutoFlow={allowAutoFlow} empty={<EmptyReportReference />} fileRoot={toTrack(detail.track).agentCwd}
    onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink} onOpenSourceLink={source => onOpenSource(target.trackId, source)}
    onOpenFileLink={file => onOpenFile(target.trackId, file)}
    templateViews={templateViews}

    linkPreview={{ files, trackId: target.trackId, report,
      renderSession: session => <SessionReferencePreview transport={transport} unauthorized={unauthorized} target={session} />,
      renderSource: source => <ReportSourcePreview transport={transport} unauthorized={unauthorized} trackId={target.trackId} target={source} />,
      renderReference: reference => <ReportReferencePreview transport={transport} unauthorized={unauthorized} target={reference}
        onOpenLink={onOpenLink} onOpenSessionLink={onOpenSessionLink} onOpenSource={onOpenSource} onOpenFile={onOpenFile} />,
    }} />;
}

function EmptyReportReference() {
  return <EmptyState variant="compact" icon={<Icon name="file" />} title="This report has no content yet." description="A preview will appear here once content is added." />;
}
