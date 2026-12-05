import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { restoreDrawerFocus } from '../drawer/restore-focus.ts';
import { useState } from '../state/public.ts';

const RETAINED_PORTAL_MOVE_EVENT = 'nc-retained-portal-move';
type RetainedPortalHostElement = HTMLElement & { ncRetainedPortalHost?: true };

/** Subscribe to destination changes on the nearest enclosing `RetainedPortal` host. */
export function subscribeRetainedPortalMove(inside: Element | null, onMove: () => void): () => void {
  for (let node = inside; node !== null; node = node.parentElement) {
    if ((node as RetainedPortalHostElement).ncRetainedPortalHost === true) {
      node.addEventListener(RETAINED_PORTAL_MOVE_EVENT, onMove);
      return () => { node.removeEventListener(RETAINED_PORTAL_MOVE_EVENT, onMove); };
    }
  }
  return () => {};
}

type RetainedPortalProps = Readonly<{
  destination: HTMLElement | null;
  active: boolean;
  mounted?: boolean;
  preserveFocus?: boolean;
  children: ReactNode;
}>;

type FocusSnapshot = Readonly<{
  element: HTMLElement;
  sourceDialog: HTMLDialogElement | null;
  selection: Readonly<{ anchor: Node; anchorOffset: number; focus: Node; focusOffset: number }> | null;
}>;

function captureFocus(host: HTMLElement): FocusSnapshot | null {
  const element = host.ownerDocument.activeElement;
  if (!(element instanceof HTMLElement) || !host.contains(element)) return null;
  const selection = host.ownerDocument.getSelection();
  return {
    element,
    sourceDialog: host.parentElement?.closest('dialog') ?? null,
    // A live Range loses its original boundaries when the host is detached.
    selection: selection?.anchorNode != null && selection.focusNode !== null
      && host.contains(selection.anchorNode) && host.contains(selection.focusNode)
      ? { anchor: selection.anchorNode, anchorOffset: selection.anchorOffset,
          focus: selection.focusNode, focusOffset: selection.focusOffset }
      : null,
  };
}

function restoreFocus(host: HTMLElement, { element, selection }: FocusSnapshot) {
  restoreDrawerFocus(element);
  if (host.ownerDocument.activeElement !== element || selection === null) return;
  // Focusing can run handlers that edit or replace the original boundaries.
  const validBoundary = (node: Node, offset: number) => node.isConnected && host.contains(node)
    && offset >= 0 && offset <= (node instanceof CharacterData ? node.length : node.childNodes.length);
  if (validBoundary(selection.anchor, selection.anchorOffset) && validBoundary(selection.focus, selection.focusOffset)) {
    host.ownerDocument.getSelection()?.setBaseAndExtent(selection.anchor, selection.anchorOffset, selection.focus, selection.focusOffset);
  }
}

export function RetainedPortal({ destination, active, mounted = active, preserveFocus = true, children }: RetainedPortalProps) {
  const [host] = useState(() => {
    const node = document.createElement('div') as RetainedPortalHostElement;
    node.style.display = 'contents';
    node.ncRetainedPortalHost = true;
    return node;
  });
  const [readyToMount, setReadyToMount] = useState(false);
  const pendingFocus = useRef<FocusSnapshot | null>(null);
  const retaining = active && preserveFocus && mounted;
  // React can hide or remove the old slot during commit, before layout effects.
  const beforeCommit = retaining && host.parentElement !== destination ? captureFocus(host) : null;

  useLayoutEffect(() => {
    if (!retaining) pendingFocus.current = null;
    if (host.parentElement !== destination) {
      if (retaining) pendingFocus.current ??= beforeCommit ?? captureFocus(host);
      if (destination === null) host.remove();
      else destination.append(host);
      host.dispatchEvent(new Event(RETAINED_PORTAL_MOVE_EVENT));
    }
    // Delay the first child mount until attachment so mount-time focus can take.
    // Keep children alive across a gap while the next slot's ref is resolving.
    setReadyToMount(ready => destination !== null || (mounted && ready));
  }, [beforeCommit, destination, host, mounted, retaining, setReadyToMount]);

  useLayoutEffect(() => () => {
    pendingFocus.current = null;
    host.remove();
  }, [host]);

  useEffect(() => {
    const snapshot = pendingFocus.current;
    if (!retaining || destination === null || snapshot === null) return;
    const closingDialog = snapshot.sourceDialog;
    const targetDialog = destination.closest('dialog');
    const stop = () => {
      dialogs.disconnect();
      visibility.disconnect();
    };
    const restore = () => {
      stop();
      if (pendingFocus.current !== snapshot || host.parentElement !== destination || !host.isConnected) return;
      if (!host.contains(snapshot.element)) { pendingFocus.current = null; return; }
      // A native dialog's close can reset selection even after the DOM move.
      const leaving = closingDialog !== targetDialog && closingDialog?.open === true;
      const entering = targetDialog !== null && !targetDialog.open;
      const blocked = snapshot.element.closest('[inert], [aria-hidden="true"]');
      if (leaving) dialogs.observe(closingDialog, { attributeFilter: ['open'] });
      if (entering) dialogs.observe(targetDialog, { attributeFilter: ['open'] });
      if (blocked !== null) visibility.observe(blocked, { attributeFilter: ['inert', 'aria-hidden'] });
      if (leaving || entering || blocked !== null) return;
      pendingFocus.current = null;
      restoreFocus(host, snapshot);
    };
    const dialogs = new MutationObserver(restore);
    const visibility = new MutationObserver(restore);
    restore();
    return stop;
  }, [destination, host, retaining]);

  return mounted && readyToMount ? createPortal(children, host) : null;
}
