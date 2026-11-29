import { useLayoutEffect, useRef, type FocusEvent, type ReactNode, type RefObject } from 'react';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { VisuallyHidden } from '../../../ui/visually-hidden/public.tsx';
import { Icon } from '../../../ui/icon/public.tsx';
import { ChronologyFold, ChronologyLine } from '../../../ui/thread/chronology.tsx';
import { restoreDrawerFocus } from '../../../ui/drawer/restore-focus.ts';
import type { ConversationActivity } from '../../../../../core/domain/conversation.ts';
import type { KeyedTranscriptGroup } from '../../../../../core/domain/conversation-groups.ts';
import styles from './activity-groups.module.css';

export type ExecutionCall = Readonly<{
  key: string;
  name: string;
  target?: string;
  status: 'complete' | 'error' | 'running';
  durationMs: number | null;
  errorMessage?: string;
  detail?: ReactNode;
}>;

/** What the reader did to one run of calls, kept across transcript updates. */
export type ToolCallGroupUi = Readonly<{
  expanded: boolean;
  /** The calls, by their `key`, whose failure detail the reader has open. */
  openedDetails: ReadonlySet<string>;
}>;

/** A run the reader has not touched: closed, every detail folded. */
export function untouchedToolCallGroup(): ToolCallGroupUi {
  return { expanded: false, openedDetails: new Set() };
}

/** `openedDetails` with `key` in or out of it, as `open` says. */
export function withDetailOpen(ui: ToolCallGroupUi, key: string, open: boolean): ToolCallGroupUi {
  if (ui.openedDetails.has(key) === open) return ui;
  const openedDetails = new Set(ui.openedDetails);
  if (open) openedDetails.add(key); else openedDetails.delete(key);
  return { ...ui, openedDetails };
}

export function toolCallGroupShowsRunning(calls: readonly ConversationActivity[], expanded: boolean): boolean {
  return expanded ? calls.some(call => call.state === 'running') : calls.at(-1)?.state === 'running';
}

type ToolCallGroupProps = Readonly<{
  calls: readonly ExecutionCall[];
  entry: string;
  ui: ToolCallGroupUi;
  onExpandedChange: (expanded: boolean) => void;
  onDetailOpenChange: (key: string, open: boolean) => void;
  live: boolean;
  showMotion: boolean;
}>;

function callMark(call: ExecutionCall, live: boolean, showMotion: boolean) {
  if (call.status === 'complete') return <Icon name="check" size="xs" />;
  if (call.status === 'error') return <ActivityIndicator state="failed" />;
  if (!live) return <span data-nc-unconfirmed="" title="Completion unconfirmed"><Icon name="info" size="xs" /></span>;
  return showMotion ? <ActivityIndicator state="working" /> : null;
}

function callLabel(call: ExecutionCall) {
  return <span className={styles.call}>
    <span className={styles.name}>{call.name}</span>{call.target !== undefined && <code className={styles.target}>{call.target}</code>}
  </span>;
}

function executionStatus(call: ExecutionCall, live: boolean) {
  if (call.status === 'error') return 'Failed';
  if (call.status === 'complete') return 'Completed';
  return live ? 'Running' : null;
}

function accessibleCallName(call: ExecutionCall, live: boolean) {
  const status = call.status === 'error' && call.errorMessage !== undefined
    ? `Error: ${call.errorMessage}`
    : executionStatus(call, live);
  return [status, call.name, call.target].filter(Boolean).join(' ');
}

function activityDuration(durationMs: number | null): string | undefined {
  if (durationMs === null || durationMs < 1_000) return undefined;
  const tenths = Math.round(durationMs / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.round(durationMs / 1_000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

export function ToolCallGroup({ calls, entry, ui, onExpandedChange, onDetailOpenChange, live, showMotion }: ToolCallGroupProps) {
  const grouped = calls.length > 1;
  const count = `${calls.length} tool calls`;
  const latest = calls[calls.length - 1];
  const duration = activityDuration(calls.reduce((sum, call) => sum + (call.status === 'running' ? 0 : call.durationMs ?? 0), 0));
  const rows = calls.map(call => {
    const mark = callMark(call, live, showMotion && (!grouped || ui.expanded));
    const label = callLabel(call);
    const status = executionStatus(call, live);
    const time = call.status === 'running' ? undefined : activityDuration(call.durationMs);
    return call.detail === undefined
      ? <ChronologyLine key={call.key} mark={mark} meta={time}>
          {status !== null && <VisuallyHidden>{status}. </VisuallyHidden>}{label}
        </ChronologyLine>
      : <ChronologyFold key={call.key} call={call.key} mark={mark} label={accessibleCallName(call, live)} summary={label} meta={time}
          open={ui.openedDetails.has(call.key)} onOpenChange={open => onDetailOpenChange(call.key, open)}>{call.detail}</ChronologyFold>;
  });
  return <div className={styles.group} data-nc-entry={entry} data-nc-chronology=""
    data-nc-live={showMotion ? '' : undefined} role={grouped ? 'group' : undefined} aria-label={grouped ? count : undefined}>
    {grouped ? <ChronologyFold mark={!ui.expanded && callMark(latest, live, showMotion)}
      label={ui.expanded ? count : `${accessibleCallName(latest, live)} ${calls.length}`}
      summary={ui.expanded ? count : <span className={styles.call}>
        <strong className={styles.name}>{count} ·</strong> {callLabel(latest)}
      </span>}
      meta={ui.expanded ? undefined : duration}
      open={ui.expanded} onOpenChange={onExpandedChange} keepMounted>{rows}</ChronologyFold> : rows}
  </div>;
}

function callAround(element: Element): string | null {
  const call = element.closest('[data-nc-call], [data-nc-detail]');
  return call?.getAttribute('data-nc-call') ?? call?.getAttribute('data-nc-detail') ?? null;
}

function rowOf(root: HTMLElement, key: string): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>('[data-nc-call]')].find(row => row.dataset.ncCall === key);
}

function headerOf(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>(':scope > [data-nc-chronology-toggle]:not([data-nc-call])');
}

/** The transcript's element for the entry keyed `key`: every child `ChatThread` draws for an entry carries `data-nc-entry`. */
function entryRoot(thread: HTMLElement, key: string): HTMLElement | null {
  for (const child of thread.children) {
    if (child instanceof HTMLElement && child.getAttribute('data-nc-entry') === key) return child;
  }
  return null;
}

/** A run of calls, of any length. */
function isRun(entry: KeyedTranscriptGroup): boolean {
  return entry.activities !== null;
}

/** A run of two or more calls with a header. */
function isGroup(entry: KeyedTranscriptGroup): boolean {
  return entry.activities !== null && entry.activities.length > 1;
}

/** Where the reader's focus is, as the transcript's last focus event said: in run `run`, on call `call`'s row or open detail — or on the run's header, `null`. */
type FocusNote = Readonly<{ run: string; call: string | null }>;

export type ToolCallFocusHost = Readonly<{
  /** For the transcript's element — the parent of every entry's element. */
  ref: RefObject<HTMLDivElement | null>;
  onFocus: (event: FocusEvent<HTMLDivElement>) => void;
  onBlur: (event: FocusEvent<HTMLDivElement>) => void;
}>;

/** The transcript-level half of where focus goes when the element under it goes. */
export function useToolCallFocus(
  entries: readonly KeyedTranscriptGroup[],
  uiOf: (run: string) => ToolCallGroupUi,
): ToolCallFocusHost {
  const ref = useRef<HTMLDivElement | null>(null);
  const note = useRef<FocusNote | null>(null);
  /* The last committed transcript — where a run that is gone stood. */
  const shown = useRef<readonly KeyedTranscriptGroup[]>([]);
  /* The element lent `tabindex` and `data-nc-landing` for a landing, for as
     long as it holds focus. */
  const lent = useRef<HTMLElement | null>(null);
  const takeBack = () => {
    const element = lent.current;
    if (element === null) return;
    lent.current = null;
    element.removeAttribute('tabindex');
    element.removeAttribute('data-nc-landing');
  };

  // Recover focus after the rendered history or disclosure changes.
  useLayoutEffect(() => {
    const thread = ref.current;
    const was = shown.current;
    shown.current = entries;
    const focused = note.current;
    const active = document.activeElement;
    /* The lent element going (its run back whole, the transcript emptied around it) sends no blur — React dispatches no event for a node it removes — so it is answered here. */
    if (lent.current !== null && active !== lent.current) takeBack();
    if (thread === null) { note.current = null; return; }
    if (focused === null) return;

    /* Dropped: the element went and the engine put focus on `<body>`. Held: focus is still in the noted run. Anything else is where the reader or another effect put it, and the note is over. */
    const dropped = active === null || active === document.body;
    const sameRun = entries.find((entry) => entry.key === focused.run);
    const sameRunRoot = sameRun === undefined ? null : entryRoot(thread, sameRun.key);
    const held = sameRunRoot !== null && sameRunRoot.contains(active);
    const closedUnder = held && sameRun !== undefined && focused.call !== null && isGroup(sameRun)
      && !uiOf(sameRun.key).expanded;
    if (held && !closedUnder) return;
    note.current = null;
    if (!dropped && !closedUnder) return;

    const target = landingFor(thread, entries, was, focused, uiOf);
    if (target === null) return;
    if (!target.hasAttribute('tabindex')) {
      target.tabIndex = -1;
      target.setAttribute('data-nc-landing', '');
      lent.current = target;
    }
    restoreDrawerFocus(target);
  });
  /* With the transcript goes its last landing: the lent element is being
     removed, and focus with it, blur or no blur. */
  useLayoutEffect(() => takeBack, []);

  return {
    ref,
    onFocus: (event) => {
      const thread = ref.current;
      const child = event.target.closest<HTMLElement>('[data-nc-entry]');
      const entry = thread === null || child === null || child.parentElement !== thread ? undefined
        : entries.find((candidate) => candidate.key === child.getAttribute('data-nc-entry'));
      if (child === null || entry?.activities == null) { note.current = null; return; }
      note.current = {
        run: entry.key,
        call: isGroup(entry) ? callAround(event.target) : entry.activities[0].id,
      };
    },
    onBlur: (event) => {
      note.current = null;
      if (event.target === lent.current) takeBack();
    },
  };
}

/** The landing; `null` only when there is nothing to land on. */
function landingFor(
  thread: HTMLElement,
  entries: readonly KeyedTranscriptGroup[],
  was: readonly KeyedTranscriptGroup[],
  focused: FocusNote,
  uiOf: (run: string) => ToolCallGroupUi,
): HTMLElement | null {
  /* The same call wherever it is drawn now — its row, when it has one and that row is shown — else the same run. */
  const byCall = focused.call === null ? undefined
    : entries.find((entry) => entry.activities?.some((activity) => activity.id === focused.call) ?? false);
  const same = byCall ?? entries.find((entry) => entry.key === focused.run);
  if (same?.activities != null) {
    const root = entryRoot(thread, same.key);
    if (root === null) return null;
    const shown = !isGroup(same) || uiOf(same.key).expanded;
    const row = focused.call !== null && shown ? rowOf(root, focused.call) : undefined;
    return row ?? (isGroup(same) ? headerOf(root) : root);
  }
  /* Where the run stood: before the first still-shown entry after it; at the end when only earlier entries survive; before everything when none do — unless the window went back. */
  const survives = new Set(entries.map((entry) => entry.key));
  const keys = was.map((entry) => entry.key);
  const next = keys.slice(keys.indexOf(focused.run) + 1).find((key) => survives.has(key));
  const stood = next !== undefined ? entries.findIndex((entry) => entry.key === next)
    : keys.some((key) => survives.has(key)) || windowWentBack(was, entries) ? entries.length
    : 0;
  /* Else the nearest run, after first — its header, or its own element if a run of one; else whatever stands there now. */
  const near = entries.slice(stood).find(isRun) ?? entries.slice(0, stood).findLast(isRun);
  const stand = near ?? entries[Math.min(stood, entries.length - 1)];
  if (stand === undefined) return null;
  const root = entryRoot(thread, stand.key);
  return root === null || near === undefined || !isGroup(near) ? root : headerOf(root);
}

/** Whether a transcript sharing no entry with the one before lies wholly before it in time. Two ranges, not an order: ranges that touch or overlap are not a contradiction. */
function windowWentBack(was: readonly KeyedTranscriptGroup[], entries: readonly KeyedTranscriptGroup[]): boolean {
  const before = timesOf(was);
  const now = timesOf(entries);
  return now.length > 0 && before.length > 0 && Math.max(...now) < Math.min(...before);
}

/** Every time stamped on the entries: a message's own, each call of a run's. */
function timesOf(entries: readonly KeyedTranscriptGroup[]): readonly number[] {
  return entries.flatMap((entry) => entry.activities?.map((activity) => activity.atMs) ?? [entry.entry.atMs]);
}
