import type { ReactNode } from 'react';
import type { ReportFileLinkTarget } from '../../../../../core/domain/report-file.ts';
import type { ReportTaskRow } from '../../../../../core/domain/track-task-inventory.ts';
import {
  isTemplateViewsState,
  type TemplateViewsProjection,
  type TemplateViewsState,
  type WidgetBlockPayload,
} from '../../../../../core/domain/report-widget.ts';
import { projectDeclarativeTable } from '../../../../../core/domain/report-value.ts';
import {
  parseBuiltinListView,
  parseBuiltinTableView,
} from '../../../../../core/domain/report-widget-compat.ts';
import {
  builtinMetricsViewSchema,
  builtinScaleViewSchema,
} from '../../../../../core/domain/report-editorial.ts';
import { builtinMemoryViewSchema } from '../../../../../core/domain/report-memory.ts';
import { EditorialMemory } from '../editorial/memory.tsx';
import { EditorialMetrics } from '../editorial/metrics.tsx';
import { EditorialScale } from '../editorial/scale.tsx';
import { EditorialChronicle } from '../editorial/chronicle.tsx';
import { ReportFlowBlock, type FlowArrival, type ReportFlowBlockProps } from '../flow/public.tsx';
import { EditorialTable } from '../editorial/table.tsx';
import { SeamlessHtmlWidget } from './seamless-html.tsx';
import styles from './widget.module.css';

function WidgetContractError({
  payload,
  issues,
}: Readonly<{
  payload: WidgetBlockPayload;
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}>) {
  return (
    <div className={styles.diagnostic} role="alert">
      <div className={styles.diagnosticTitle}>Widget contract validation failed: {payload.use} ({'from' in payload ? payload.from : payload.view ?? 'inline data'})</div>
      <div>{issues.map((issue) => `${issue.path.map(String).join('.') || '$'}: ${issue.message}`).join('; ')}</div>
    </div>
  );
}

export function ReportWidgetBlock({
  payload,
  projection: rawProjection,
  flowArrival,
  onControlFlowNode,
  taskRows,
  renderText,
  renderMarkdown,
  onOpenFile,
  onOpenWorker,
  onOpenTrack,
}: Readonly<{
  payload: WidgetBlockPayload;
  projection?: TemplateViewsProjection | TemplateViewsState;
  flowArrival?: FlowArrival;
  onControlFlowNode?: ReportFlowBlockProps['onControlFlowNode'];
  taskRows?: readonly ReportTaskRow[];
  renderText: (text: string) => ReactNode;
  renderMarkdown?: (markdown: string, key: string) => ReactNode;
  onOpenFile?: (target: ReportFileLinkTarget) => void;
  onOpenWorker?: (sessionId: string) => void;
  onOpenTrack?: (trackId: string) => void;
}>) {
  let viewData: unknown = 'data' in payload ? payload.data : undefined;
  let projection: TemplateViewsProjection | undefined;
  const binding = 'from' in payload ? payload.from : payload.view;
  const view = 'view' in payload ? payload.view : undefined;
  const title = payload.title?.trim() || binding;
  if (viewData === undefined) {
    const state = isTemplateViewsState(rawProjection) ? rawProjection : undefined;
    if (state?.status === 'loading') {
      return <div className={styles.diagnostic} role="status">Loading view {binding}…</div>;
    }
    if (state?.status === 'error') {
      return (
        <div className={styles.diagnostic} role="alert">
          <div className={styles.diagnosticTitle}>Failed to load view: {binding}</div>
          <div>{state.message}</div>
        </div>
      );
    }

    projection = state?.projection ?? (isTemplateViewsState(rawProjection) ? undefined : rawProjection);
    if (projection === undefined || binding === undefined) {
      return (
        <div className={styles.emptyNote} role="note">
          <div>Live view: {title}</div>
          <div>Open the Track page to see the full view projection.</div>
        </div>
      );
    }

    if ('from' in payload) {
      const result = projectDeclarativeTable(payload, projection);
      if (result.status === 'error') {
        return (
          <div className={styles.diagnostic} role="alert">
            <div className={styles.diagnosticTitle}>Table binding failed: {payload.title ?? payload.from}</div>
            <div>{result.message}</div>
          </div>
        );
      }
      return (
        <EditorialTable
          payload={result.table}
          title={payload.from}
          renderText={renderText}
          renderMarkdown={renderMarkdown}
        />
      );
    }

    // Flow reads directly from the kernel projection, independent of template diagnostics.
    if (payload.use === 'builtin:flow') {
      const flow = projection.flow;
      if (flow == null || (flow.nodes.length === 0 && flow.archived.length === 0)) {
        return (
          <div className={styles.emptyNote} role="note">
            <div>{payload.title ?? 'Flow'}</div>
            <div>No active or archived flow steps yet.</div>
          </div>
        );
      }
      return (
        <ReportFlowBlock
          flow={flow}
          arrival={flowArrival}
          onControlFlowNode={onControlFlowNode}
          title={payload.title ?? undefined}
          renderText={renderText}
          renderMarkdown={renderMarkdown}
          onOpenWorker={onOpenWorker}
          onOpenTrack={onOpenTrack}
        />
      );
    }

    const diagnostic = projection.diagnostics.find((entry) => entry.view === view);
    if (diagnostic !== undefined) {
      return (
        <div className={styles.diagnostic} role="alert">
          <div className={styles.diagnosticTitle}>View projection failed: {view}</div>
          <div>{diagnostic.message}</div>
        </div>
      );
    }

    viewData = view !== undefined && Object.hasOwn(projection.views, view) ? projection.views[view] : undefined;
    if (viewData === undefined) {
      return (
        <div className={styles.diagnostic} role="note">
          <div className={styles.diagnosticTitle}>View not found: {view}</div>
          <div>This view is not declared by the template or data is not ready yet.</div>
        </div>
      );
    }
  }

  if (payload.use === 'builtin:memory') {
    const parsed = builtinMemoryViewSchema.safeParse(viewData);
    if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
    return <EditorialMemory payload={parsed.data} renderMarkdown={renderMarkdown} onOpenTrack={onOpenTrack} />;
  }

  if (payload.use === 'builtin:metrics') {
    const parsed = payload.data === undefined
      ? builtinMetricsViewSchema.safeParse(viewData)
      : { success: true as const, data: payload.data };
    if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
    return <EditorialMetrics payload={parsed.data} title={payload.title} renderMarkdown={renderMarkdown} />;
  }

  if (payload.use === 'builtin:scale') {
    const parsed = payload.data === undefined
      ? builtinScaleViewSchema.safeParse(viewData)
      : { success: true as const, data: payload.data };
    if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
    return <EditorialScale payload={parsed.data} title={payload.title} renderMarkdown={renderMarkdown} />;
  }

  if (payload.use === 'builtin:list') {
    const parsed = payload.data === undefined
      ? parseBuiltinListView(viewData)
      : { success: true as const, data: payload.data, legacyMetricsTable: undefined };
    if (!parsed.success) {
      return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
    }
    const { legacyMetricsTable } = parsed;
    if (parsed.data.items.length === 0 && legacyMetricsTable === undefined) {
      return (
        <div className={styles.emptyNote} role="note">
          {(parsed.data.title || title) && <div>{parsed.data.title || title}</div>}
          <div>No items yet.</div>
        </div>
      );
    }

    return (
      <>
        {legacyMetricsTable !== undefined && (
          <EditorialTable
            payload={legacyMetricsTable}
            title={title}
            renderText={renderText}
            renderMarkdown={renderMarkdown}
          />
        )}
        {parsed.data.items.length > 0 && (
          <EditorialChronicle
            payload={parsed.data}
            taskRows={taskRows}
            renderText={renderText}
            renderMarkdown={renderMarkdown}
            onOpenWorker={onOpenWorker}
          />
        )}
      </>
    );
  }

  if (payload.use === 'builtin:table') {
    const parsed = payload.data === undefined
      ? parseBuiltinTableView(viewData)
      : { success: true as const, data: payload.data };
    if (!parsed.success) {
      return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
    }
    return (
      <EditorialTable
        payload={parsed.data}
        title={title}
        renderText={renderText}
        renderMarkdown={renderMarkdown}
      />
    );
  }

  if (projection === undefined || payload.use.startsWith('builtin:')) {
    return (
      <div className={styles.diagnostic} role="note">
        <div className={styles.diagnosticTitle}>Unsupported built-in view: {payload.use}</div>
      </div>
    );
  }

  const normalizedKey = payload.use.replace(/^\.\//, '');
  const html = projection.widgets[payload.use] ?? projection.widgets[normalizedKey];
  if (html === undefined) {
    return (
      <div className={styles.diagnostic} role="alert">
        <div className={styles.diagnosticTitle}>HTML widget not found: {payload.use}</div>
        <div>Ensure the file exists in the template package directory.</div>
      </div>
    );
  }

  return (
    <SeamlessHtmlWidget
      html={html}
      title={payload.title ?? view ?? payload.use}
      data={viewData}
      chrome={payload.chrome ?? 'seamless'}
      initialHeight={payload.height ?? 140}
      onOpenFile={onOpenFile}
      onOpenWorker={onOpenWorker}
      onOpenTrack={onOpenTrack}
    />
  );
}
