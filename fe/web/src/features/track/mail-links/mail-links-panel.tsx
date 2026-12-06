import type { TrackMailLinksResponseDto } from '../../../../../core/api/generated/wire.ts';
import { resolveMailLinkOrigin } from '../../../../../core/domain/track-mail-links.ts';
import { Button, IconButton } from '../../../ui/button/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { useCopyText } from '../../../ui/operation-feedback/use-copy-text.ts';
import { ContextGroup, ContextList } from '../../../ui/panel-card/context.tsx';
import { VisuallyHidden } from '../../../ui/visually-hidden/public.tsx';
import styles from './mail-links.module.css';

function CopyUrlButton({ label, text }: { label: string; text: string }) {
  const { copy, status } = useCopyText(text);
  return <>
    <IconButton size="sm" variant="ghost" label={label} tooltip={status || 'Copy URL'}
      icon={<Icon name={status === 'Copied' ? 'check' : 'copy'} size="sm" />}
      onClick={() => { void copy(); }} />
    <VisuallyHidden role="status">{status}</VisuallyHidden>
  </>;
}

export function TrackMailLinksPanel({ data, revoke }: {
  data?: TrackMailLinksResponseDto;
  revoke: {
    submit: (linkId: string) => void;
    pending: boolean;
    linkId?: string;
    error?: string;
  };
}) {
  const activeLinks = data?.links.filter(link => link.revokedAtMs === null) ?? [];
  if (activeLinks.length === 0) return null;

  const origin = resolveMailLinkOrigin(window.location, data?.publicOrigin);

  return <ContextGroup title="Mail links" collapsible open companion="section">
    <ContextList companion>
      {activeLinks.map(link => {
        const label = link.label || 'Untitled link';
        const url = origin + link.endpointPath;
        const tooltip = link.messageCount > 0
          ? `${label} · ${link.tokenPrefix}… · ${link.messageCount} ${link.messageCount === 1 ? 'message' : 'messages'}`
          : `${label} · ${link.tokenPrefix}…`;
        const revoking = revoke.pending && revoke.linkId === link.id;
        const rowError = revoke.linkId === link.id ? revoke.error : undefined;

        return <li key={link.id} className={styles.panelItem}>
          <div className={styles.panelRow}>
            <span className={styles.panelIcon} aria-hidden="true"><Icon name="link" size="sm" /></span>
            <span className={styles.panelLabel} title={tooltip}>
              <span className={styles.panelName}>{label}</span>
              {link.messageCount > 0 && <span className={styles.panelCount}>{link.messageCount}</span>}
            </span>
            <div className={styles.panelActions}>
              <CopyUrlButton label={`Copy URL for ${label}`} text={url} />
              <Button label="Revoke" aria-label={`Revoke ${label}`} size="sm" variant="ghost"
                className={styles.revokeButton} busy={revoking} isDisabled={revoke.pending}
                onClick={() => { revoke.submit(link.id); }} />
            </div>
          </div>
          {rowError !== undefined && <p role="alert" className={styles.panelError}>{rowError}</p>}
        </li>;
      })}
    </ContextList>
  </ContextGroup>;
}
