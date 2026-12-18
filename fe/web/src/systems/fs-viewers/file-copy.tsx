import { useEffect, useLayoutEffect, useRef } from 'react';
import type { WorkspaceFilePort } from '../../../../core/domain/fs.ts';
import { Button } from '../../ui/button/public.tsx';
import { Icon } from '../../ui/icon/public.tsx';
import { writeClipboardText } from '../../ui/operation-feedback/clipboard.ts';
import { useState } from '../../ui/state/public.ts';
import type { FileResource } from './file-resource.ts';
import styles from './workspace-file-view.module.css';

type TextFile = Extract<FileResource, { kind: 'loaded' | 'html' }>;
const copyLimitMiB = 16;

// Keep the request alive when the lazy editor replaces its fallback toolbar.
export function useFileCopyAction(file: TextFile | null, files: WorkspaceFilePort) {
  const [status, setStatus] = useState('');
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setStatus('');
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [file, files, setStatus]);

  useEffect(() => {
    if (!status || status === 'Copying…') return;
    const timer = window.setTimeout(() => setStatus(''), 3000);
    return () => window.clearTimeout(timer);
  }, [status, setStatus]);

  async function copy(source: TextFile) {
    if (pending.current !== null) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    setStatus('Copying…');
    try {
      let text = source.text;
      if (source.kind === 'loaded' && source.truncated) {
        const result = await files.readFile(source.path, { maxBytes: copyLimitMiB * 1024 * 1024, signal });
        if (signal.aborted) return;
        if (result.isBinary || result.path !== source.path) {
          setStatus('Copy failed');
          return;
        }
        if (result.truncated) {
          setStatus(`File exceeds ${copyLimitMiB} MiB`);
          return;
        }
        text = result.text;
      }
      await writeClipboardText(text);
      if (!signal.aborted) setStatus('Copied');
    } catch {
      if (!signal.aborted) setStatus('Copy failed');
    } finally {
      if (!signal.aborted) pending.current = null;
    }
  }

  if (file === null) return undefined;
  return <Button className={styles.copy} label="Copy file contents" size="sm" variant="tertiary"
    icon={<Icon name={status === 'Copied' ? 'check' : 'copy'} size="sm" />}
    busy={status === 'Copying…'} onClick={() => { void copy(file); }}>
    <span role="status">{status || 'Copy file'}</span>
  </Button>;
}
