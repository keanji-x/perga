import { IconButton } from '../../../ui/button/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { useCopyText } from '../../../ui/operation-feedback/use-copy-text.ts';
import { VisuallyHidden } from '../../../ui/visually-hidden/public.tsx';

export function MailLinkCopyButton({ label, text, tooltip = 'Copy' }: { label: string; text: string; tooltip?: string }) {
  const { copy, status } = useCopyText(text);
  const copied = status === 'Copied';
  return <>
    <IconButton size="sm" variant="ghost" label={label} tooltip={status || tooltip}
      icon={<Icon name={copied ? 'check' : 'copy'} size="sm" />}
      onClick={() => { void copy(); }} />
    <VisuallyHidden role="status">{status}</VisuallyHidden>
  </>;
}
