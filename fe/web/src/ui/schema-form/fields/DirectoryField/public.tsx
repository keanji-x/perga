import { Button } from '../../../button/public.tsx';
// The directory control uses its visible name or a caller's native label. The full path is described separately.

import { useEffect, useId, type ReactNode } from 'react';

import { useState } from '../../../state/public.ts';
import { useDialogView } from '../../../dialog/public.tsx';
import { Icon } from '../../../icon/public.tsx';
import { VisuallyHidden } from '../../../visually-hidden/public.tsx';
import { DirectoryBrowser, type DirectoryMode, type ListDirectory } from '../../../directory-browser/public.tsx';
import styles from './directory-field.module.css';

/** The last segment, or `/` for the root; an empty value renders no text. */
function basenameOf(path: string): string {
  if (path === '') return '';
  const trimmed = path.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

export interface DirectoryFieldProps {
  value: string; onChange: (path: string) => void; listDirectory: ListDirectory;
  id?: string; placeholder?: string; mode?: DirectoryMode;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

export function DirectoryField({
  value, onChange, listDirectory, id, placeholder, mode = 'directory',
  'aria-describedby': describedBy, 'aria-invalid': invalid,
}: DirectoryFieldProps): ReactNode {
  const [browsing, setBrowsing] = useState(false);
  const dialog = useDialogView();
  const pathDescriptionId = `${useId()}-directory-field-path`;
  const initialPath = mode === 'file' && value ? value.slice(0, value.lastIndexOf('/')) || '/' : value || null;
  useEffect(() => {
    if (!dialog || !browsing) return;
    const cancel = () => setBrowsing(false);
    return dialog.pushView({ title: mode === 'file' ? 'Choose a file or folder' : 'Choose a directory', onEscape: cancel,
      body: <DirectoryBrowser listDirectory={listDirectory} initialPath={initialPath} mode={mode} onCancel={cancel} onSelect={(path) => { onChange(path); setBrowsing(false); }}/>,
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- capture value and callbacks only when browsing toggles; value changes must not repush the child view.
  }, [browsing, dialog]);
  /* The purpose phrase: the chip's text while empty, the first half of the name once set. Mode-aware default; a trailing ellipsis is dropped since it is the "this opens something" convention. */
  const purpose = (placeholder ?? '').replace(/…$/u, '').trim()
    || (mode === 'file' ? 'Choose a file' : 'Choose a directory');
  const name = value === '' ? purpose : `${purpose}: ${value}`;
  const description = [describedBy, value === '' ? undefined : pathDescriptionId].filter(Boolean).join(' ');
  return (
    <div className={styles.field}>
      <Button
        type="button"
        id={id}
        variant="secondary"
        size="sm"
        className={styles.trigger}
        aria-haspopup="dialog"
        aria-describedby={description || undefined}
        aria-invalid={invalid}
        title={name}
        data-nc-empty={value === '' || undefined}
        icon={<Icon name="folder" size="sm" />}
        /* The basename, not the path: a row of chips cannot hold a full path without becoming the row. */
        label={value === '' ? purpose : basenameOf(value)}
        onClick={() => setBrowsing(true)}
      />
      {/* Rendered only when there is a path: an empty description is a node screen readers still walk into. */}
      {value !== '' && (
        <VisuallyHidden id={pathDescriptionId}>{value}</VisuallyHidden>
      )}
      {browsing && !dialog && (
        <DirectoryBrowser listDirectory={listDirectory} initialPath={initialPath} mode={mode} onCancel={() => setBrowsing(false)} onSelect={(path) => { onChange(path); setBrowsing(false); }}/>
      )}
    </div>
  );
}
