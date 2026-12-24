import type { TerminalDto } from '../../../../../core/api/perga-v1.ts';
import { ApiError, classifyFailure, NotSentError } from '../../../../../core/domain/failure-class.ts';
import { readKeyedCreateFailure, TERMINAL_CREATE_FAILURES, TERMINAL_CREATE_TEXT, type NewTerminalBody } from '../../../../../core/domain/track.ts';
import { orderTerminals } from '../../../../../core/view/track-page.ts';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useState } from '../../../ui/state/public.ts';
import { TerminalPane } from './terminal-pane.tsx';
import styles from './workbench.module.css';
import { DrawerHeader } from '../../../ui/drawer/header.tsx';
import { LoadingStatus } from '../../../ui/loading-status/public.tsx';
import { useCompactViewport } from '../../../ui/viewport/public.ts';

type TerminalRequest = Readonly<{ key: string; body: NewTerminalBody }>;
export type TerminalWorkbenchSession = {
  held: TerminalRequest | null;
  pending: Promise<TerminalDto> | null;
  selected: string | null;
  epoch: number;
  error: string | null;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
  changed: () => void;
};

/** Signed-in, memory-only terminal intents outlive the route DOM. */
export function createTerminalWorkbenchSessions() {
  const tracks = new Map<string, TerminalWorkbenchSession>();
  return { forTrack: (trackId: string): TerminalWorkbenchSession => {
    let session = tracks.get(trackId);
    if (session === undefined) {
      const listeners = new Set<() => void>();
      let revision = 0;
      session = { held: null, pending: null, selected: null, epoch: 0, error: null,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        getSnapshot: () => revision,
        changed: () => { revision += 1; listeners.forEach(listener => listener()); },
      };
      tracks.set(trackId, session);
    }
    return session;
  } };
}

/** Track owns selection and the held create intent; app injects transport and idempotency policy. */
export function useTerminalWorkbench({ trackId, terminals, create, request, session, onHide }: {
  trackId: string;
  onHide: () => void;
  session: TerminalWorkbenchSession;
  terminals: readonly TerminalDto[];
  create: (body: NewTerminalBody, key: string) => Promise<TerminalDto>;
  request: () => TerminalRequest;
}) {
  const [open, setOpen] = useState(false);
  useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [visited, setVisited] = useState<readonly string[]>([]);
  const [focus, setFocus] = useState(false);
  const compact = useCompactViewport();
  const compactRef = useRef(compact);
  compactRef.current = compact;
  useEffect(() => { if (compact) { session.epoch += 1; setFocus(false); } }, [compact, session]);
  const alive = useRef(true);
  const opener = useRef<HTMLElement | null>(null);
  const orderedTerminals = useMemo(() => orderTerminals(terminals), [terminals]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, [trackId]);
  useEffect(() => {
    if (!open) return;
    const moved = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-nc-terminal-workbench]') === null) setFocus(false);
    };
    document.addEventListener('focusin', moved);
    return () => document.removeEventListener('focusin', moved);
  }, [open]);
  const select = (id: string) => {
    session.epoch += 1;
    session.selected = id;
    session.changed();
    setFocus(true);
  };
  const createOne = (returnFocus: HTMLElement | null = null) => {
    if (session.pending !== null) return;
    const resent = session.held !== null;
    const intent = session.held ?? request();
    session.held = intent;
    session.error = null;
    const origin = document.activeElement;
    const epoch = session.epoch;
    const operation = create(intent.body, intent.key);
    session.pending = operation;
    session.changed();
    void operation.then(terminal => {
      session.held = null;
      if (epoch === session.epoch) session.selected = terminal.id;
      if (!alive.current) return;
      // Completion never opens a hidden view or steals a later focus owner's caret.
      // When opening hid the companion panel, the browser moves focus to body; treat that as an unclaimed handoff.
      const active = document.activeElement;
      const workbenchOwnsFocus = active instanceof Element && active.closest('[data-nc-terminal-workbench]') !== null;
      setFocus(!compactRef.current && epoch === session.epoch && (
        active === origin
        || active === document.body
        || workbenchOwnsFocus
        || (returnFocus !== null && active === returnFocus)
      ));
    }, (cause: unknown) => {
      const notSent = cause instanceof NotSentError;
      const outcome = classifyFailure(cause instanceof ApiError ? cause.failure : null, TERMINAL_CREATE_FAILURES);
      if (notSent ? !resent : outcome !== 'unknown') session.held = null;
      session.error = notSent && resent
        ? TERMINAL_CREATE_TEXT.unknown
        : readKeyedCreateFailure(cause, TERMINAL_CREATE_FAILURES, TERMINAL_CREATE_TEXT).text;
    }).finally(() => {
      if (session.pending === operation) session.pending = null;
      session.changed();
    });
  };
  const reveal = (id?: string) => {
    if (compactRef.current) return;
    if (session.pending === null) session.epoch += 1;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
    // An explicit inventory choice supersedes a pending create's selection,
    // while the held request keeps its original key/body until it settles.
    if (id !== undefined && terminals.some(terminal => terminal.id === id)) { select(id); return; }
    // Unknown outcomes retain the first body/key even if a refresh has found terminals meanwhile.
    if (session.held !== null) { createOne(); return; }
    if (selectedId !== null) select(selectedId);
    else createOne();
  };
  const focusFallback = () => {
    const title = document.querySelector<HTMLElement>('[data-nc-page-title]');
    if (title !== null) {
      title.focus({ preventScroll: true });
      if (document.activeElement === title) return;
    }
    document.querySelector<HTMLElement>('[data-nc-track-page] header button:not([disabled]):not([aria-disabled="true"])')
      ?.focus({ preventScroll: true });
  };
  const hide = () => {
    session.epoch += 1;
    setOpen(false);
    setFocus(false);
    onHide();
    const target = opener.current;
    if (target !== null && target.isConnected) {
      target.focus({ preventScroll: true });
      // When the panel was hidden off [data-nc-drawer-open], focus() may need one frame to take.
      if (document.activeElement !== target) {
        requestAnimationFrame(() => {
          if (target.isConnected) target.focus({ preventScroll: true });
          else focusFallback();
        });
      }
      return;
    }
    focusFallback();
  };
  // Deletion chooses another existing option but never implicitly creates a replacement.
  const selectedId = terminals.some(terminal => terminal.id === session.selected) ? session.selected : orderedTerminals[0]?.id ?? null;
  // Every displayed selection, including list/deletion fallback, enters the retained set
  // before its pane mounts. Unvisited terminals remain unattached.
  if (open && !compact && selectedId !== null && !visited.includes(selectedId)) setVisited([...visited, selectedId]);
  return { open, selectedId, orderedTerminals, visited, pending: session.pending !== null, canRetry: session.held !== null, error: session.error, focus, reveal, hide, select,
    suspend: () => { session.epoch += 1; setOpen(false); setFocus(false); onHide(); }, blur: () => setFocus(false), retry: () => { if (session.held !== null) createOne(); }, newSession: (returnFocus: HTMLElement | null) => { session.epoch += 1; if (!open) opener.current = returnFocus; setOpen(true); createOne(returnFocus); } };
}

export type TerminalWorkbench = ReturnType<typeof useTerminalWorkbench>;

export function TerminalWorkbenchView({
  workbench,
  terminals,
  visible,
  animating = false,
  onOpenConversation,
  onRemove,
}: {
  workbench: TerminalWorkbench;
  terminals: readonly TerminalDto[];
  visible: boolean;
  animating?: boolean;
  onOpenConversation?: () => void;
  onRemove: (id: string) => void;
}) {
  return <div className={styles.workbench} data-nc-terminal-workbench="" hidden={!visible} inert={!visible} aria-hidden={!visible || undefined}>
    {workbench.selectedId === null && (
      <DrawerHeader
        title="Terminal"
        closeLabel="Hide terminal"
        onClose={workbench.hide}
      />
    )}
    {terminals.filter(terminal => workbench.visited.includes(terminal.id)).map(terminal => {
      const selected = visible && terminal.id === workbench.selectedId;
      return <TerminalPane
        key={terminal.id}
        terminal={terminal}
        terminals={workbench.orderedTerminals}
        visible={selected}
        focused={selected && workbench.focus}
        resizeFrozen={animating}
        pending={workbench.pending}
        onSelect={workbench.select}
        onNewSession={workbench.newSession}
        onOpenConversation={onOpenConversation}
        onHide={workbench.hide}
        onRemove={() => onRemove(terminal.id)}
      />;
    })}
    {workbench.pending && <LoadingStatus padded>Creating terminal…</LoadingStatus>}
    {workbench.error !== null && <p role="alert">{workbench.error} {workbench.canRetry && <button type="button" data-nc-action="tertiary" disabled={workbench.pending} onClick={workbench.retry}>Try again</button>}</p>}
  </div>;
}
