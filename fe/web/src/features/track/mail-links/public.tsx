import { type FormEvent } from 'react';
import type { CreateTrackMailLinkResponseDto } from '../../../../../core/api/generated/wire.ts';
import {
  isLoopbackMailHost, mailLinkInstructions, mintDraftMailLink, resolveMailLinkOrigin, type DraftMailLink,
} from '../../../../../core/domain/track-mail-links.ts';
import { Button } from '../../../ui/button/public.tsx';
import { Dialog, type DialogOrigin } from '../../../ui/dialog/public.tsx';
import { TextInput } from '../../../ui/field/public.tsx';
import { writeClipboardText } from '../../../ui/operation-feedback/clipboard.ts';
import { useState } from '../../../ui/state/public.ts';
import styles from './mail-links.module.css';

export { TrackMailLinksPanel } from './mail-links-panel.tsx';

type NewMailLinkDialogProps = {
  origin: DialogOrigin;
  publicOrigin?: string | null;
  initialDraft?: DraftMailLink;
  onClose: () => void;
  create: {
    submit: (
      label: string,
      readDraft: () => Readonly<{ linkId: string; token: string }>,
      onCreated: (receipt: CreateTrackMailLinkResponseDto) => void,
    ) => void;
    pending: boolean;
    error?: string;
  };
};

/** Single-step dialog: URL & token are pre-generated; Create & copy persists, copies, and closes. */
export function NewMailLinkDialog({ origin, publicOrigin = null, initialDraft, onClose, create }: NewMailLinkDialogProps) {
  const [label, setLabel] = useState('');
  const [draft] = useState<DraftMailLink>(() => initialDraft ?? mintDraftMailLink());
  const [createdFallback, setCreatedFallback] = useState<Readonly<{ endpoint: string; token: string }>>();
  const [copyError, setCopyError] = useState(false);

  const resolvedOrigin = resolveMailLinkOrigin(window.location, publicOrigin);
  const endpoint = createdFallback?.endpoint ?? (resolvedOrigin + draft.endpointPath);
  const token = createdFallback?.token ?? draft.token;
  const loopback = isLoopbackMailHost(new URL(resolvedOrigin).hostname);

  async function copyAndClose(targetEndpoint: string, targetToken: string) {
    try {
      await writeClipboardText(mailLinkInstructions(targetEndpoint, targetToken));
      onClose();
    } catch {
      setCreatedFallback({ endpoint: targetEndpoint, token: targetToken });
      setCopyError(true);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (create.pending) return;
    if (createdFallback !== undefined) {
      void copyAndClose(createdFallback.endpoint, createdFallback.token);
      return;
    }
    create.submit(
      label.trim(),
      () => ({ linkId: draft.linkId, token: draft.token }),
      receipt => {
        const finalOrigin = resolveMailLinkOrigin(window.location, receipt.publicOrigin);
        const finalEndpoint = finalOrigin + receipt.link.endpointPath;
        void copyAndClose(finalEndpoint, receipt.token);
      },
    );
  }

  return <Dialog purpose="form" title="New mail link" origin={origin} open hideClose={create.pending}
    onClose={() => { if (!create.pending) onClose(); }}>
    <form className={styles.content} onSubmit={submit}>
      <TextInput label="Label (optional)" isLabelHidden placeholder="Label (optional)" maxLength={80}
        value={label} onChange={setLabel} readOnly={create.pending || createdFallback !== undefined}
        isDisabled={createdFallback !== undefined} />

      <dl className={styles.credentials}>
        <div className={styles.credentialRow}>
          <dt className={styles.credentialKey}>URL</dt>
          <dd className={styles.credentialValue}><code className={styles.secret}>{endpoint}</code></dd>
        </div>
        <div className={styles.credentialRow}>
          <dt className={styles.credentialKey}>Token</dt>
          <dd className={styles.credentialValue}><code className={styles.secret}>{token}</code></dd>
        </div>
      </dl>

      {create.error !== undefined && <p role="alert" className={styles.error}>{create.error}</p>}
      {copyError && <p role="alert" className={styles.error}>Link created, but clipboard access failed. Copy it below.</p>}

      <div className={styles.footer}>
        <span className={styles.footerMeta}>
          <span>Token shown once</span>
          {loopback && <span className={styles.loopbackNote}>· Local only</span>}
        </span>
        <div className={styles.footerActions}>
          <Button label={createdFallback === undefined ? 'Cancel' : 'Close'} variant="ghost" size="sm"
            isDisabled={create.pending} onClick={onClose} />
          <Button label={createdFallback === undefined ? 'Create & copy' : 'Copy'} type="submit"
            variant="primary" size="sm" busy={create.pending} />
        </div>
      </div>
    </form>
  </Dialog>;
}
