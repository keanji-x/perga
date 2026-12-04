import { useRef } from 'react';
import type { DialogOrigin } from '../../../ui/dialog/public.tsx';
// Track-owned menu; hosts supply persistence and navigation-free actions.
import { DropdownMenu, DropdownMenuItem, DropdownMenuDivider } from '../../../ui/menu/public.tsx';
import { isClosed, trackDisplayTitle, type Track } from '../../../../../core/domain/track.ts';
import { Icon } from '../../../ui/icon/public.tsx';

export type TrackActionsProps = Readonly<{
  track: Pick<Track, 'id' | 'title' | 'closedAt' | 'pinnedAt' | 'updatedAt' | 'working' | 'attention'>;
  areaPinned: boolean;
  onSetPinned: (id: string, pinned: boolean) => void;
  onSetAreaPinned: (id: string, pinned: boolean) => void;
  onMarkUnread: (id: string) => void;
  onClose?: (source: HTMLElement | null) => void;
  onShare?: (id: string, origin: DialogOrigin) => void;
  onDelete?: (id: string, origin: DialogOrigin) => void;
  className?: string;

}>;

export function TrackActions({ track, areaPinned, onSetPinned, onSetAreaPinned, onMarkUnread, onClose, onShare, onDelete, className }: TrackActionsProps) {
  const sourceRef = useRef<HTMLSpanElement | null>(null);
  const close = isClosed(track) ? undefined : onClose;
  return <span ref={sourceRef} style={{ display: 'inline-flex' }}><DropdownMenu placement="below" alignment="end" button={{
    label: `Actions for track ${trackDisplayTitle(track.title)}`, icon: <Icon name="more" size="sm" />,
    isIconOnly: true, variant: 'ghost', size: 'sm', className,
  }}>
    <DropdownMenuItem label={track.pinnedAt === null ? 'Pin globally' : 'Unpin globally'} onClick={() => onSetPinned(track.id, track.pinnedAt === null)} />
    <DropdownMenuItem label={areaPinned ? 'Unpin within area' : 'Pin within area'} onClick={() => onSetAreaPinned(track.id, !areaPinned)} />
    <DropdownMenuItem label="Mark as unread" onClick={() => onMarkUnread(track.id)} />
    {onShare !== undefined && <DropdownMenuItem label="Share track" onClick={() => onShare(track.id, { kind: 'anchor', anchor: { ref: sourceRef }, unavailable: 'surface-center' })} />}
    {(close !== undefined || onDelete !== undefined) && <DropdownMenuDivider />}
    {close !== undefined && <DropdownMenuItem label="Close" onClick={() => close(sourceRef.current)} />}
    {onDelete !== undefined && <DropdownMenuItem label="Delete track" variant="destructive" onClick={() => onDelete(track.id, { kind: 'anchor', anchor: { ref: sourceRef }, unavailable: 'surface-center' })} />}
  </DropdownMenu></span>;
}
