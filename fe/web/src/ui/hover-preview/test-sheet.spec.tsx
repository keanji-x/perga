import { useRef, type ReactNode } from 'react';
import { Sheet, type SheetCloseReason } from '../sheet/public.tsx';

export function PreviewTestSheet({ open, label = 'Reading host', children, onCloseRequest }: {
  open: boolean;
  label?: string;
  children: ReactNode;
  onCloseRequest: (reason: SheetCloseReason) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const finalFocus = useRef<HTMLElement>(null);
  return <Sheet enabled open={open} label={label} frame={{ heightPx: 650, bottomInsetPx: 0 }}
    dialogRef={dialog} panelRef={panel} desktopFooterRef={footer} finalFocusRef={finalFocus}
    footer={null} onFooterHeight={() => {}} focusInput={false} resolveInitialFocus={() => null}
    onCloseRequest={onCloseRequest}>
    <div style={{ padding: 32 }}>{children}</div>
  </Sheet>;
}
