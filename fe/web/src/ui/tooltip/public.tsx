import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import { useRender } from '@base-ui/react/use-render';
import { cloneElement, useEffect, useEffectEvent, useId, type AriaAttributes, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { overlaySide, type Alignment, type Placement } from '../overlay/placement.ts';
import { overlayStyles as overlay, useOverlay, useOverlayLift } from '../overlay/surface.ts';
import { useState } from '../state/public.ts';
import styles from './tooltip.module.css';

/** Decorates the existing trigger, retaining its ref, events and accessible name. */
export function Tooltip({ content, children, placement = 'above', alignment = 'center', delay = 200, describe = true, disabled = false, canOpen }: {
  content: ReactNode;
  children: ReactElement<AriaAttributes>;
  placement?: Placement;
  alignment?: Alignment;
  delay?: number;
  describe?: boolean;
  disabled?: boolean;
  canOpen?: () => boolean;
}) {
  const [mode, setMode] = useState<'closed' | 'transient' | 'touch'>('closed');
  const id = useId();
  if (disabled && mode !== 'closed') setMode('closed');
  const showing = mode !== 'closed' && !disabled;
  const ariaDisabled = children.props['aria-disabled'];
  const explainOnTap = ariaDisabled === true || ariaDisabled === 'true';
  const surface = useOverlay(showing);
  useOverlayLift(showing, surface);
  const { trigger } = surface;
  const hasOpenCheck = canOpen !== undefined;
  const recheckOpen = useEffectEvent(() => {
    if (canOpen?.() === false) setMode('closed');
  });
  useEffect(() => {
    if (showing && hasOpenCheck) recheckOpen();
  }, [showing, hasOpenCheck, content]);
  useEffect(() => {
    if (!showing || !hasOpenCheck || trigger === null) return;
    const observer = new ResizeObserver(() => { recheckOpen(); });
    observer.observe(trigger);
    return () => { observer.disconnect(); };
  }, [showing, hasOpenCheck, trigger]);

  return <BaseTooltip.Root open={showing} onOpenChange={(next, details) => {
    // Touch can emit compatibility hover events after the press. The tooltip
    // opened by a tap stays up until the next tap or a normal dismissal.
    if (mode === 'touch' && details.reason === 'trigger-hover') {
      details.cancel();
      return;
    }
    if (!surface.canDismiss(details)) return;
    if (next && canOpen?.() === false) {
      details.cancel();
      return;
    }
    // Let the trigger's owner handle Escape while the tooltip dismisses.
    if (details.reason === 'escape-key') details.allowPropagation();
    setMode(next ? 'transient' : 'closed');
  }}>
    <BaseTooltip.Trigger ref={surface.setTrigger} delay={delay} disabled={disabled} closeOnClick={!explainOnTap}
      onClickCapture={event => {
        // The disabled control still blocks the action in its ordinary click handler.
        const native = event.nativeEvent;
        if (!disabled && explainOnTap && native instanceof PointerEvent && native.pointerType === 'touch') {
          if (mode === 'touch') setMode('closed');
          else if (canOpen?.() !== false) setMode('touch');
        }
      }}
      render={props => <TooltipAnchor element={children} trigger={props} descriptionId={describe && showing ? id : undefined} />} />
    <BaseTooltip.Portal container={surface.container}>
      <BaseTooltip.Positioner ref={surface.positioner} inert={!showing} aria-hidden={!showing || undefined} positionMethod="fixed" side={overlaySide(placement)}
        align={alignment} className={overlay.positioner}>
        <BaseTooltip.Popup ref={surface.setPopup} role="tooltip" id={id} className={`${overlay.paper} ${styles.tooltip}`}>{content}</BaseTooltip.Popup>
      </BaseTooltip.Positioner>
    </BaseTooltip.Portal>
  </BaseTooltip.Root>;
}

type TriggerRender = Exclude<NonNullable<ComponentProps<typeof BaseTooltip.Trigger>['render']>, ReactElement>;
function TooltipAnchor({ element, trigger, descriptionId }: {
  element: ReactElement<AriaAttributes>;
  trigger: Parameters<TriggerRender>[0];
  descriptionId?: string;
}) {
  const describedBy = [element.props['aria-describedby'], descriptionId]
    .filter(Boolean).join(' ') || undefined;
  return useRender({ render: cloneElement(element, { 'aria-describedby': describedBy }), props: { ...trigger } });
}
