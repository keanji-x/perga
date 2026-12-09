import type { ReactNode } from 'react';
import type { ReportFileLinkTarget } from '../../../../../core/domain/report-file.ts';
import type { ReportTaskRow } from '../../../../../core/domain/track-task-inventory.ts';
import {
  builtinListViewSchema,
  isTemplateViewsState,
  type TemplateViewsProjection,
  type TemplateViewsState,
  type WidgetBlockPayload,
} from '../../../../../core/domain/report-widget.ts';
import { projectDeclarativeTable, resolveReportValueBinding, stripFactMetadata } from '../../../../../core/domain/report-value.ts';
import {
  builtinMetricsViewSchema,
  builtinSankeyViewSchema,
  builtinScaleViewSchema,
  builtinTableViewSchema,
} from '../../../../../core/domain/report-editorial.ts';
import { builtinMemoryViewSchema } from '../../../../../core/domain/report-memory.ts';
import { EditorialMemory } from '../editorial/memory.tsx';
import { EditorialMetrics } from '../editorial/metrics.tsx';
import { EditorialScale } from '../editorial/scale.tsx';
import { EditorialSankey } from '../editorial/sankey.tsx';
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
      <div className={styles.diagnosticTitle}>Widget contract validation failed: {payload.use} ({'from' in payload ? payload.from : 'inline data'})</div>
      <div>{issues.map((issue) => `${issue.path.map(String).join('.') || '$'}: ${issue.message}`).join('; ')}</div>
    </div>
  );
}

type WidgetRendering = Readonly<{
  onControlFlowNode?: ReportFlowBlockProps['onControlFlowNode'];
  taskRows?: readonly ReportTaskRow[];
  renderText: (text: string) => ReactNode;
  renderMarkdown?: (markdown: string, key: string) => ReactNode;
  onOpenFile?: (target: ReportFileLinkTarget) => void;
  onOpenWorker?: (sessionId: string) => void;
  onOpenTrack?: (trackId: string) => void;
}>;

export function ReportWidgetBlock({
  payload,
  projection: rawProjection,
  flowArrival,
  ...rendering
}: WidgetRendering & Readonly<{
  payload: WidgetBlockPayload;
  projection?: TemplateViewsProjection | TemplateViewsState;
  flowArrival?: FlowArrival;
}>) {
  if ('data' in payload) {
    return <BuiltinWidgetData payload={payload} data={payload.data} {...rendering} />;
  }

  const binding = payload.use === 'builtin:flow' ? 'Flow' : bindingLabel(payload.from);
  const title = payload.title?.trim() || binding;
  let projection = rawProjection;
  if (isTemplateViewsState(projection)) {
    if (projection.status === 'loading') {
      return <div className={styles.diagnostic} role="status">Loading {title}…</div>;
    }
    if (projection.status === 'error') {
      return <WidgetDiagnostic title={`Failed to load ${title}`} message={projection.message} />;
    }
    projection = projection.projection;
  }
  if (projection === undefined) {
    return (
      <div className={styles.emptyNote} role="note">
        <div>Live widget: {title}</div>
        <div>Open the Track page to see live values.</div>
      </div>
    );
  }

  if (payload.use === 'builtin:flow') {
    const flow = projection.flow;
    if (flow == null || (flow.nodes.length === 0 && flow.archived.length === 0)) {
      return (
        <div className={styles.emptyNote} role="note">
          <div>{title}</div>
          <div>No active or archived flow steps yet.</div>
        </div>
      );
    }
    return <ReportFlowBlock flow={flow} arrival={flowArrival} title={payload.title ?? undefined} {...rendering} />;
  }

  if ('columns' in payload) {
    const result = projectDeclarativeTable(payload, projection);
    if (result.status === 'error') {
      return <WidgetDiagnostic title={`Table binding failed: ${title}`} message={result.message} />;
    }
    return <EditorialTable payload={result.table} title={title} {...rendering} />;
  }

  const result = resolveReportValueBinding(payload.from, projection);
  if (result.status !== 'ready') {
    return <WidgetDiagnostic title={`Widget binding failed: ${title}`} message={result.message} />;
  }

  const data = payload.from.startsWith('val:') ? result.rawValue : stripFactMetadata(result.rawValue);
  if (payload.use.startsWith('./widgets/')) {
    const html = projection.widgets[payload.use];
    if (html === undefined) {
      return <WidgetDiagnostic title={`HTML widget not found: ${payload.use}`}
        message="Ensure the file exists in the template package directory." />;
    }
    return (
      <SeamlessHtmlWidget
        html={html}
        title={title}
        data={data}
        chrome={payload.chrome ?? 'seamless'}
        initialHeight={payload.height ?? 140}
        onOpenFile={rendering.onOpenFile}
        onOpenWorker={rendering.onOpenWorker}
        onOpenTrack={rendering.onOpenTrack}
      />
    );
  }

  return <BuiltinWidgetData payload={payload} data={data} {...rendering} />;
}

function bindingLabel(from: string): string {
  return from.slice(from.indexOf(':') + 1);
}

function WidgetDiagnostic({ title, message }: Readonly<{ title: string; message: string }>) {
  return (
    <div className={styles.diagnostic} role="alert">
      <div className={styles.diagnosticTitle}>{title}</div>
      <div>{message}</div>
    </div>
  );
}

function BuiltinWidgetData({ payload, data, ...rendering }: WidgetRendering & Readonly<{
  payload: WidgetBlockPayload;
  data: unknown;
}>) {
  const title = payload.title?.trim() || ('from' in payload ? bindingLabel(payload.from) : undefined);
  switch (payload.use) {
    case 'builtin:memory': {
      const parsed = builtinMemoryViewSchema.safeParse(data);
      if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
      return <EditorialMemory payload={parsed.data} {...rendering} />;
    }
    case 'builtin:metrics': {
      const parsed = builtinMetricsViewSchema.safeParse(data);
      if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
      return <EditorialMetrics payload={parsed.data} title={payload.title} {...rendering} />;
    }
    case 'builtin:scale': {
      const parsed = builtinScaleViewSchema.safeParse(data);
      if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
      return <EditorialScale payload={parsed.data} title={payload.title} {...rendering} />;
    }
    case 'builtin:sankey': {
      const parsed = builtinSankeyViewSchema.safeParse(data);
      if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
      return <EditorialSankey payload={parsed.data} title={payload.title} {...rendering} />;
    }
    case 'builtin:list': {
      const parsed = builtinListViewSchema.safeParse(data);
      if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
      if (parsed.data.items.length === 0) {
        return (
          <div className={styles.emptyNote} role="note">
            {(parsed.data.title || title) && <div>{parsed.data.title || title}</div>}
            <div>No items yet.</div>
          </div>
        );
      }
      return <EditorialChronicle payload={parsed.data} {...rendering} />;
    }
    case 'builtin:table': {
      const parsed = builtinTableViewSchema.safeParse(data);
      if (!parsed.success) return <WidgetContractError payload={payload} issues={parsed.error.issues} />;
      return <EditorialTable payload={parsed.data} title={title} {...rendering} />;
    }
  }
}
