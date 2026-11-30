import { isImeKeyEvent } from '../utils/public.ts';

export type Layer = {
  depth: number;
  container: () => HTMLElement | null;
  anchor?: () => HTMLElement | null;
  present: () => boolean;
  dismiss?: () => void;
};

type Stack = {
  layers: Set<Layer>;
  composing: boolean;
  stop: () => void;
  pointerOwner?: Layer;
};

const stacks = new WeakMap<Document, Stack>();

export function topLayer(layers: ReadonlySet<Layer>): Layer | undefined {
  let top: Layer | undefined;
  for (const layer of layers) {
    if (!layer.present()) continue;
    if (top === undefined || layer.depth >= top.depth) top = layer;
  }
  return top;
}

export function layerStack(doc: Document): Stack | undefined {
  return stacks.get(doc);
}

export function registerLayer(doc: Document, layer: Layer): () => void {
  let stack = stacks.get(doc);
  if (stack === undefined) {
    const layers = new Set<Layer>();
    const owner: Stack = { layers, composing: false, stop: () => controller.abort() };
    const controller = new AbortController();
    const { signal } = controller;
    doc.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const top = topLayer(layers);
      if (top === undefined) return;
      if (owner.composing || isImeKeyEvent(event)) {
        event.preventDefault();
      } else if (top.dismiss !== undefined) {
        event.preventDefault();
        top.dismiss();
      }
    }, { signal });
    doc.addEventListener('compositionstart', () => { owner.composing = true; }, { signal });
    doc.addEventListener('compositionend', () => { owner.composing = false; }, { signal });
    // A Base UI popup can close on pointerdown, ahead of its parent's mousedown.
    doc.addEventListener('pointerdown', () => { owner.pointerOwner = topLayer(layers); }, { capture: true, signal });
    doc.addEventListener('mouseup', () => { owner.pointerOwner = undefined; }, { signal });
    doc.addEventListener('pointercancel', () => { owner.pointerOwner = undefined; }, { signal });
    stacks.set(doc, owner);
    stack = owner;
  }
  stack.layers.add(layer);
  return () => {
    stack.layers.delete(layer);
    if (stack.layers.size > 0) return;
    stack.stop();
    stacks.delete(doc);
  };
}

type BackgroundAttributes = Readonly<{ inert: string | null; ariaHidden: string | null }>;
type DialogStack = {
  portals: HTMLElement[];
  background: Map<Element, BackgroundAttributes>;
  overflow: string;
};
const dialogStacks = new WeakMap<Document, DialogStack>();

function restoreBackground(element: Element, { inert, ariaHidden }: BackgroundAttributes) {
  if (inert === null) element.removeAttribute('inert');
  else element.setAttribute('inert', inert);
  if (ariaHidden === null) element.removeAttribute('aria-hidden');
  else element.setAttribute('aria-hidden', ariaHidden);
}

export function activeDialogPortal(doc: Document): HTMLElement | undefined {
  const stack = dialogStacks.get(doc);
  return stack?.portals.at(-1);
}

function syncDialogBackground(body: HTMLElement, stack: DialogStack) {
  const active = stack.portals.at(-1);
  for (const element of body.children) {
    if (element === active) {
      const original = stack.background.get(element);
      if (original !== undefined) {
        restoreBackground(element, original);
        stack.background.delete(element);
      }
    } else if (!stack.background.has(element)) {
      stack.background.set(element, { inert: element.getAttribute('inert'), ariaHidden: element.getAttribute('aria-hidden') });
      element.setAttribute('inert', '');
      element.setAttribute('aria-hidden', 'true');
    }
  }
}

export function registerDialogPortal(portal: HTMLElement): () => void {
  const doc = portal.ownerDocument;
  const { body } = doc;
  let stack = dialogStacks.get(doc);
  if (stack === undefined) {
    stack = { portals: [], background: new Map(), overflow: body.style.overflow };
    dialogStacks.set(doc, stack);
    body.style.overflow = 'hidden';
  }
  const activeStack = stack;
  activeStack.portals.push(portal);
  syncDialogBackground(body, activeStack);
  return () => {
    activeStack.portals = activeStack.portals.filter(candidate => candidate !== portal);
    if (activeStack.portals.length > 0) {
      syncDialogBackground(body, activeStack);
      return;
    }
    for (const [element, original] of activeStack.background) restoreBackground(element, original);
    body.style.overflow = activeStack.overflow;
    dialogStacks.delete(doc);
  };
}
