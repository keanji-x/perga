import { useEffect, useRef } from 'react';
import type { DialogOrigin } from '../../../ui/dialog/public.tsx';
// Track-owned menu; hosts supply persistence and navigation-free actions.
import { trackReportLinkUrl } from '../../../../../core/domain/report.ts';
import { writeClipboardText } from '../../../ui/operation-feedback/clipboard.ts';
import { useState } from '../../../ui/state/public.ts';
import { VisuallyHidden } from '../../../ui/visually-hidden/public.tsx';
import { DropdownMenu, DropdownMenuItem, DropdownMenuDivider, DropdownMenuSubMenu } from '../../../ui/menu/public.tsx';
import { isClosed, trackDisplayTitle, type Track } from '../../../../../core/domain/track.ts';
import { Icon } from '../../../ui/icon/public.tsx';

export type TrackActionsProps = Readonly<{
  track: Pick<Track, 'id' | 'title' | 'closedAt' | 'pinnedAt' | 'updatedAt' | 'working' | 'attention'>;
  areaPinned: boolean;
  onSetPinned: (id: string, pinned: boolean) => void;
  onSetAreaPinned: (id: string, pinned: boolean) => void;
  unread: boolean;
  onSetUnread: ((id: string, unread: boolean) => void) | undefined;
  onClose?: (source: HTMLElement | null) => void;
  onShare?: (id: string, origin: DialogOrigin) => void;
  onDelete?: (id: string, origin: DialogOrigin) => void;
  className?: string;

}>;

export function TrackActions({ track, areaPinned, onSetPinned, onSetAreaPinned, unread, onSetUnread, onClose, onShare, onDelete, className }: TrackActionsProps) {
  const sourceRef = useRef<HTMLSpanElement | null>(null);
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);
  const copy = (text: string) => {
    void writeClipboardText(text).then(() => setFeedback('Copied'), () => setFeedback('Copy failed'));
  };
  const close = isClosed(track) ? undefined : onClose;
  return <span ref={sourceRef} style={{ display: 'inline-flex' }}><DropdownMenu placement="below" alignment="end" button={{
    label: `Actions for track ${trackDisplayTitle(track.title)}`, title: feedback || undefined,
    icon: <Icon name={feedback === 'Copied' ? 'check' : feedback ? 'info' : 'more'} size="sm" />,
    isIconOnly: true, variant: 'ghost', size: 'sm', className,
  }}>
    <DropdownMenuItem label={track.pinnedAt === null ? 'Pin globally' : 'Unpin globally'} onClick={() => onSetPinned(track.id, track.pinnedAt === null)} />
    <DropdownMenuItem label={areaPinned ? 'Unpin within area' : 'Pin within area'} onClick={() => onSetAreaPinned(track.id, !areaPinned)} />
    <DropdownMenuItem label={unread ? 'Mark as read' : 'Mark as unread'} isDisabled={onSetUnread === undefined}
      onClick={() => onSetUnread?.(track.id, !unread)} />
    {onShare !== undefined && <DropdownMenuItem label="Share track" onClick={() => onShare(track.id, { kind: 'anchor', anchor: { ref: sourceRef }, unavailable: 'surface-center' })} />}
    <DropdownMenuSubMenu label="Copy">
      <DropdownMenuItem label="Track link" icon={<Icon name="link" size="sm" />} onClick={() => copy(trackReportLinkUrl(track.id))} />
      <DropdownMenuItem label="Track ID" icon={<Icon name="copy" size="sm" />} onClick={() => copy(track.id)} />
    </DropdownMenuSubMenu>
    {(close !== undefined || onDelete !== undefined) && <DropdownMenuDivider />}
    {close !== undefined && <DropdownMenuItem label="Close" onClick={() => close(sourceRef.current)} />}
    {onDelete !== undefined && <DropdownMenuItem label="Delete track" variant="destructive" onClick={() => onDelete(track.id, { kind: 'anchor', anchor: { ref: sourceRef }, unavailable: 'surface-center' })} />}
  </DropdownMenu><VisuallyHidden role="status">{feedback}</VisuallyHidden></span>;
}
