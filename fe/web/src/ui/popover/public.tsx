import { Popover as BasePopover } from '@base-ui/react/popover';
import type { ComponentProps, CSSProperties, ReactElement, ReactNode } from 'react';
import { Icon } from '../icon/public.tsx';
import { LayerDepthProvider } from '../layer/public.tsx';
import { overlaySide, type Alignment, type Placement } from '../overlay/placement.ts';
import { overlayStyles as overlay, useOverlay, useOverlayLift } from '../overlay/surface.ts';
import { useState } from '../state/public.ts';
import styles from './popover.module.css';

export function Popover({ label, content, children, placement = 'below', alignment = 'center',
  width, isOpen, onOpenChange, isEnabled = true, hasCloseButton = true,
}: {
  label: string;
  content: ReactNode;
  children: NonNullable<ComponentProps<typeof BasePopover.Trigger>['render']>;
  placement?: Placement;
  alignment?: Alignment;
  width?: CSSProperties['width'];
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  isEnabled?: boolean;
  hasCloseButton?: boolean;
}): ReactElement {
  const [internalOpen, setOpen] = useState(false);
  const open = isEnabled && (isOpen ?? internalOpen);
  const surface = useOverlay(open);
  useOverlayLift(open, surface);
  return <BasePopover.Root open={open} onOpenChange={(next, details) => {
    if (!surface.canDismiss(details)) return;
    if (isOpen === undefined) setOpen(next);
    onOpenChange?.(next);
  }}>
    <BasePopover.Trigger ref={surface.setTrigger} disabled={!isEnabled} render={children} />
    <LayerDepthProvider>
      <BasePopover.Portal container={surface.container} keepMounted>
        <BasePopover.Positioner ref={surface.positioner} inert={!open} aria-hidden={!open || undefined} positionMethod="fixed" className={overlay.positioner}
          side={overlaySide(placement)} align={alignment}>
          <BasePopover.Popup ref={surface.setPopup} aria-label={label}
            className={`${overlay.paper} ${styles.popover}`} style={{ inlineSize: width }}>
            {hasCloseButton && <BasePopover.Close className={styles.close} aria-label="Close"><Icon name="close" size="sm" /></BasePopover.Close>}
            {content}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </LayerDepthProvider>
  </BasePopover.Root>;
}
