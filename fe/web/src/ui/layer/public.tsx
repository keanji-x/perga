import { createContext, useContext, useCallback, useLayoutEffect, useRef, type ReactNode } from 'react';
import { isImeKeyEvent } from '../utils/public.ts';
import { layerStack, registerLayer, topLayer, type Layer } from './stack.ts';

/** Returns the rendered modal dialogs in DOM order. */
export function openModalDialogs(doc: Document = document): HTMLElement[] {
  return Array.from(doc.querySelectorAll<HTMLElement>(':is([role="dialog"][aria-modal="true"], dialog:modal)'))
    .filter(dialog => dialog.getClientRects().length > 0 && dialog.closest('[hidden]') === null);
}

export function modalIsOpen(doc: Document = document): boolean {
  return openModalDialogs(doc).length > 0;
}

const LayerDepth = createContext(0);

/** Keeps portal children above their React owner even when they initially open together. */
export function LayerDepthProvider({ children }: { children: ReactNode }) {
  const depth = useContext(LayerDepth);
  return <LayerDepth.Provider value={depth + 1}>{children}</LayerDepth.Provider>;
}

export type UseLayerDismissalOptions = {
  isActive: boolean;
  onDismiss: () => void;
  getContainer: () => HTMLElement | null;
  isPresent?: () => boolean;
};
export type UseLayerDismissalReturn = { shouldDismissOnCloseRequest: () => boolean };

type LayerOptions = Omit<UseLayerDismissalOptions, 'onDismiss'> & {
  onDismiss?: () => void;
  getAnchor?: () => HTMLElement | null;
};

function useDismissalRegistration(options: LayerOptions) {
  const depth = useContext(LayerDepth);
  const latest = useRef(options);
  latest.current = options;
  const registration = useRef<{ doc: Document; layer: Layer } | null>(null);
  const custom = options.onDismiss !== undefined;
  useLayoutEffect(() => {
    if (!options.isActive) return;
    const doc = latest.current.getAnchor?.()?.ownerDocument ?? latest.current.getContainer()?.ownerDocument ?? document;
    const layer: Layer = {
      depth,
      container: () => latest.current.getContainer(),
      anchor: () => latest.current.getAnchor?.() ?? null,
      present: () => latest.current.isPresent?.() ?? true,
      dismiss: custom ? () => latest.current.onDismiss?.() : undefined,
    };
    registration.current = { doc, layer };
    const dispose = registerLayer(doc, layer);
    return () => { registration.current = null; dispose(); };
  }, [custom, depth, options.isActive]);
  return registration;
}

/** Escape is offered to the top layer after the focused control handles it. */
export function useLayerDismissal(options: UseLayerDismissalOptions): UseLayerDismissalReturn {
  const registration = useDismissalRegistration(options);
  return {
    shouldDismissOnCloseRequest: () => {
      const entry = registration.current;
      const stack = entry && layerStack(entry.doc);
      return !!stack && !stack.composing && topLayer(stack.layers) === entry.layer;
    },
  };
}

type DismissEvent = {
  reason: string;
  event: Event;
  cancel: () => void;
  allowPropagation: () => void;
};

/** Base UI retains its own focus and input semantics. Only its top layer may claim Escape. */
export function useFloatingDismissal(options: Omit<LayerOptions, 'onDismiss'>) {
  const registration = useDismissalRegistration(options);
  return (details: DismissEvent) => {
    const entry = registration.current;
    if (entry === null) return true;
    const stack = layerStack(entry.doc);
    if (stack === undefined) return true;
    if (details.reason === 'escape-key') {
      const event = details.event as KeyboardEvent;
      if (event.defaultPrevented || stack.composing || isImeKeyEvent(event) || topLayer(stack.layers) !== entry.layer) {
        details.cancel();
        details.allowPropagation();
        return false;
      }
    }
    return true;
  };
}

export function canDismissOnBackdrop(container: HTMLElement | null): boolean {
  if (container === null) return false;
  const stack = layerStack(container.ownerDocument);
  const owner = stack && (stack.pointerOwner ?? topLayer(stack.layers));
  return owner === undefined || owner.container() === container;
}

/** A portaled popup belongs to the control that opened it for focus and outside presses. */
export function containsLayerTarget(container: HTMLElement | null, target: EventTarget | null): boolean {
  if (container === null || !(target instanceof Node)) return false;
  if (container.contains(target)) return true;
  const layers = layerStack(container.ownerDocument)?.layers;
  if (layers === undefined) return false;
  for (const layer of layers) {
    const anchor = layer.anchor?.();
    if (anchor && anchor !== target && layer.container()?.contains(target) && containsLayerTarget(container, anchor)) return true;
  }
  return false;
}

/** Manual top-layer hosting for a surface whose owner measures and positions its own content. */
export function useLayer(present: boolean) {
  return useCallback((host: HTMLDivElement | null) => {
    if (!present || !host?.showPopover) return;
    host.showPopover();
    return () => { if (host.matches(':popover-open')) host.hidePopover(); };
  }, [present]);
}
