import type { ReactNode } from 'react';
import {
  formatLiveValue, resolveReportValue, type ReportValueLinkTarget,
} from '../../../../../core/domain/report-value.ts';
import {
  isTemplateViewsState, type TemplateViewsProjection, type TemplateViewsState,
} from '../../../../../core/domain/report-widget.ts';
import { Icon } from '../../../ui/icon/public.tsx';
import { Popover } from '../../../ui/popover/public.tsx';
import styles from './document.module.css';

export function LiveValue({ target, label, body, templateViews }: Readonly<{
  target: ReportValueLinkTarget;
  label: string;
  body: ReactNode;
  templateViews?: TemplateViewsProjection | TemplateViewsState;
}>) {
  const state = isTemplateViewsState(templateViews) ? templateViews : undefined;
  if (target.valid && state?.status === 'loading') return <span className={styles.liveValueLoading}>{body}</span>;

  const projection = isTemplateViewsState(templateViews)
    ? templateViews.status === 'ready' ? templateViews.projection : undefined
    : templateViews;
  const resolved = target.valid && projection !== undefined ? resolveReportValue(target, projection) : undefined;
  const provenance = resolved?.status === 'ready' ? resolved.provenance : undefined;
  const fact = provenance?.kind === 'fact' || provenance?.kind === 'mount' ? provenance : undefined;
  const factSource = provenance?.kind === 'mount' ? provenance.factSource : fact?.source;
  const updatedAt = fact?.updatedAt ?? (provenance?.kind === 'mount' && provenance.updatedAtMs !== undefined
    ? new Date(provenance.updatedAtMs).toUTCString()
    : undefined);
  const error = !target.valid ? 'Invalid live value reference.'
    : state?.status === 'error' ? state.message
    : resolved?.status === 'ready' ? undefined : resolved?.message;
  const formatted = target.valid && resolved?.status === 'ready'
    ? formatLiveValue(resolved.rawValue, target.options)
    : undefined;
  if (formatted === undefined && error === undefined) return body;

  const name = label || 'Live value';
  return (
    <Popover
      label={name}
      alignment="start"
      content={(
        <div className={styles.liveValueDetails}>
          <strong>{name}</strong>
          <dl>
            <dt>Path</dt>
            <dd><code>{target.valid ? `${target.root}:${target.path}` : target.destination}</code></dd>
            {resolved?.status === 'ready' && (
              <>
                <dt>Raw value</dt>
                <dd><code>{JSON.stringify(resolved.rawValue) ?? '—'}</code></dd>
                {provenance?.kind === 'snapshot' && (
                  <>
                    <dt>Data revision</dt>
                    <dd>{provenance.dataRev}</dd>
                    <dt>Compute revision</dt>
                    <dd>{provenance.computeRev}</dd>
                  </>
                )}
                {provenance?.kind === 'mount' && (
                  <>
                    <dt>Source Track</dt>
                    <dd>{provenance.sourceTitle ?? provenance.sourceTrackId}</dd>
                    {provenance.dataRev !== undefined && <>
                      <dt>Data revision</dt>
                      <dd>{provenance.dataRev}</dd>
                    </>}
                    {provenance.source === 'val' && provenance.computeRev !== undefined && <>
                      <dt>Compute revision</dt>
                      <dd>{provenance.computeRev}</dd>
                    </>}
                    {provenance.sourceClosed && <>
                      <dt>Status</dt>
                      <dd>Source Track closed</dd>
                    </>}
                  </>
                )}
                {updatedAt !== undefined && (
                  <>
                    <dt>Updated</dt>
                    <dd>{updatedAt}</dd>
                  </>
                )}
                {factSource !== undefined && (
                  <>
                    <dt>Source</dt>
                    <dd>{factSource}</dd>
                  </>
                )}
              </>
            )}
            {error !== undefined && (
              <>
                <dt>Error</dt>
                <dd>{error}</dd>
              </>
            )}
          </dl>
        </div>
      )}
    >
      <button
        type="button"
        className={`${styles.link} ${styles.liveValue}`}
        aria-label={`${name}: ${formatted?.text ?? 'unavailable'}`}
        data-nc-tone={error === undefined ? formatted?.tone : 'bad'}
      >
        {formatted?.text ?? body}
        {error !== undefined && <Icon name="info" size="xs" className={styles.liveValueBadge} />}
      </button>
    </Popover>
  );
}
