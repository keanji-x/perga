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
