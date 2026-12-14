import { VisuallyHidden } from '../../../ui/visually-hidden/public.tsx';
import { providerPresentation } from '../../../../../core/domain/provider-presentation.ts';
import inventoryStyles from './inventory.module.css';
import { EmptyState } from '../../../ui/empty-state/public.tsx';
import { inventoryEmptyContent } from './empty-content.tsx';
import { useRef } from 'react';
import type { DialogOrigin } from '../../../ui/dialog/public.tsx';
// The desktop track panel, painted from `core/view`'s panel view model.
// A row or empty leaf is pending until its module says which module it lands in; a module leaf is finished.

import { DropdownMenuItem } from '../../../ui/menu/public.tsx';
import { ContextGroup, ContextItem, ContextList } from '../../../ui/panel-card/context.tsx';
import { ListText } from '../../../ui/list-typography/public.tsx';
import { type ReactNode } from 'react';

import { inventorySections, inventoryNeedsAttention, panelRowGroup, type InventoryGroupKey } from '../../../../../core/view/panel-groups.ts';
import { InventoryGroups } from './inventory-groups.tsx';
import { FIELD, MARKER, paintPanel } from '../../../../../core/view/panel.ts';
import type {
  ActionSupport, PanelRow, RowAction, RowModuleView, RowPainter, TrackPageView,
} from '../../../../../core/view/panel.ts';
import { executionActivityLabelOf, progressActivity, progressStatusLabel, progressWorkingKind } from '../../../../../core/view/track-page.ts';
import { activityLabelOf, activityOrder, sourceWorkingKind, type WorkingKind, type ActivityState, type TrackActivitySource } from '../../../../../core/domain/activity.ts';
import { ActivityIndicator } from '../../../ui/activity-indicator/public.tsx';
import { PanelModule } from '../../../ui/panel-card/public.tsx';
import { InventoryIcon, InventoryKind } from './inventory-kind.tsx';

/** A row or an empty line, painted as far as it can be here; `paint` is called from `module()` and nowhere else. */
type PendingLeaf = Readonly<{
  slot: 'row' | 'empty';
  activity: ActivityState;
  workingKind?: WorkingKind;
  needsAttention: (moduleKey: RowModuleView['key']) => boolean;
  group: (moduleKey: RowModuleView['key']) => InventoryGroupKey;
  paint: (moduleKey: RowModuleView['key']) => ReactNode;
}>;

/** A module, which needs nothing further. */
type ModuleLeaf = Readonly<{ slot: 'module'; node: ReactNode }>;

/** A tagged union: only a pending leaf ever needs a key, and it never reaches the top level. */
export type DesktopLeaf = PendingLeaf | ModuleLeaf;

export type DesktopPainterDeps = Readonly<{
  workbenchDisclosure?: Readonly<{ open: boolean | undefined; onOpenChange: (open: boolean) => void }>;
  progressDisclosure?: Readonly<{ open: boolean; onOpenChange: (open: boolean) => void }>;
  extraProgressSources?: readonly TrackActivitySource[];
  onRevealActivitySource?: (source: TrackActivitySource) => void;
  /** Other contextual content already gives the card its visible empty state. */
  suppressEmpty?: boolean;
  onOpenCard?: (cardId: string) => void;
  onOpenTask?: (blockId: string) => void;
  onDeleteCard?: (cardId: string, origin: DialogOrigin) => void;
  /** The Terminals module head's `+`, composed by `app/router`; travels as an opaque node. */
  cardsAction?: ReactNode;
  /** Compact, already-derived progress for the Tasks module head. */
  taskSummary?: string | null;
}>;

/** One marker attribute, spelled from `MARKER` / `FIELD` so no name is retyped here. */
const mark = (name: string, value: string): Readonly<Record<string, string>> => ({ [name]: value });

/** What a painter needs from one of a row's actions. `null` when absent — never derived, or filtered by the capability table — and both mean draw no control. */
type Control = Readonly<{
  id: string;
  label: string | null;
  hint: string | null;
  description: string | null;
}>;

function control(row: PanelRow, kind: RowAction['kind']): Control | null {
  for (const action of row.actions) {
    if (action.kind !== kind) continue;
    return {
      id: action.kind === 'reveal-block' ? action.blockId : action.cardId,
      label: action.label,
      hint: action.hint,
      description: action.description,
    };
  }
  return null;
}

/** `null` must emit no attribute at all: a second accessible name overrides a control's visible text (WCAG 2.5.3). */
function wording(action: Control): Readonly<Record<string, string>> {
  return {
    ...(action.label === null ? {} : { 'aria-label': action.label }),
    ...(action.hint === null ? {} : { title: action.hint }),
    ...(action.description === null ? {} : { 'aria-description': action.description }),
  };
}

/** Nonvisual metadata preserves the projection and accessible descriptions. */
function rowMetadata(row: PanelRow, moduleKey: RowModuleView['key'], activityText: string | null): ReactNode {
  return <VisuallyHidden data-nc-inventory-metadata="">
    {row.activity !== null && <>
      <span data-nc-activity={row.activity} aria-hidden="true" />
      {activityText !== null && <span>{activityText}</span>}
    </>}
    {moduleKey === 'tasks' && row.status !== null && <span {...mark(MARKER.status, row.status.token)} title={row.status.phrase}
      {...(moduleKey === 'tasks' ? { 'aria-hidden': true, 'data-nc-task-status-text': '' } : {})}>
      {row.status.token}
    </span>}
    {row.badges.filter(badge => moduleKey !== 'cards' || badge.id !== 'task').map(badge => <ListText tone="secondary" key={badge.id}
      className={badge.struck ? inventoryStyles.taskWithdrawn : undefined} aria-hidden={moduleKey === 'cards' ? true : undefined}
      {...mark(MARKER.badge, badge.id)}>{badge.text}</ListText>)}
  </VisuallyHidden>;
}

/** The reveal button covers the task row, including its provider label. */
function taskRow(row: PanelRow, deps: DesktopPainterDeps): ReactNode {
  const reveal = control(row, 'reveal-block');
  const state = progressActivity(row);
  const workingKind = progressWorkingKind(row);
  const revealControl = (
    <button
      type="button"
      className={inventoryStyles.taskReveal}
      {...(reveal === null ? {} : { ...mark(MARKER.action, 'reveal-block'), ...wording(reveal) })}
      onClick={reveal === null ? undefined : () => deps.onOpenTask?.(reveal.id)}
    >
      <ListText tone="primary" className={inventoryStyles.taskKey} {...mark(MARKER.field, FIELD.title)}>{row.title}</ListText>
      <ActivityIndicator state={state} workingKind={workingKind} />
      {rowMetadata(row, 'tasks', row.activity === null ? null : activityLabelOf(row.activity, workingKind))}
    </button>
  );
  return (
    <li key={row.id} className={inventoryStyles.taskRow} {...mark(MARKER.row, row.id)}>
      {revealControl}
      {row.kind !== null && <ListText tone="secondary" className={inventoryStyles.taskKind}
        title={providerPresentation(row.kind).label} {...mark(MARKER.field, FIELD.kind)}><InventoryKind kind={row.kind} /></ListText>}
    </li>
  );
}

function progressSuffix(label: string | null, activity: ActivityState): string | null {
  if (label === 'Finished' || (activity === 'working' && (label === 'Working' || label === 'Running' || label === 'Running task' || label === 'Watching'))) return null;
  return label;
}

/** A Progress or Terminals row. */
function ContextRow({ row, rowActivity, deps }: { row: PanelRow; rowActivity: ActivityState; deps: DesktopPainterDeps }) {
  const sourceRef = useRef<HTMLLIElement | null>(null);
  const reveal = control(row, 'reveal-block');
  const open = control(row, 'open-card');
  const primary = reveal ?? open;
  const isTask = reveal !== null;
  const remove = control(row, 'delete-card');
  const icon = row.kind === null ? (isTask ? 'tasks' : 'file') : <InventoryIcon kind={row.kind} />;
  const workingKind = isTask ? progressWorkingKind(row) : undefined;
  const activityText = executionActivityLabelOf(row.activity, workingKind);
  const phase = row.status?.token === 'verifying' ? 'Verifying' : progressStatusLabel(row);
  const suffix = progressSuffix(phase, rowActivity);
  const detail = [row.title, row.kind === null ? null : providerPresentation(row.kind).label, row.status?.phrase, activityText].filter(Boolean).join(' · ');
  return <li ref={sourceRef} key={row.id} title={detail} {...mark(MARKER.row, row.id)}>
    <ContextItem icon={icon} label={<span className={row.badges.some(badge => badge.struck) ? inventoryStyles.taskWithdrawn : undefined}
        {...mark(MARKER.field, FIELD.title)}>{row.title}</span>}
      companion={{ activity: rowActivity, suffix: suffix === null ? undefined : <span aria-hidden="true">{suffix}</span> }}
      trailing={rowActivity === 'quiet' ? undefined : <ActivityIndicator state={rowActivity} workingKind={workingKind} />}
      metadata={<>
        {row.kind !== null && <VisuallyHidden aria-hidden="true" {...mark(MARKER.field, FIELD.kind)}>{row.kind}</VisuallyHidden>}
        {rowMetadata(row, isTask ? 'tasks' : 'cards', activityText)}
        {!isTask && row.status !== null && <VisuallyHidden><span aria-hidden="true" {...mark(MARKER.status, row.status.token)} title={row.status.phrase}>{row.status.token}</span></VisuallyHidden>}
        {!isTask && row.badges.filter(badge => badge.id === 'task').map(badge => <VisuallyHidden key={badge.id} {...mark(MARKER.badge, badge.id)}>{badge.text}</VisuallyHidden>)}
      </>}
      buttonProps={{ ...(primary === null ? {} : { ...mark(MARKER.action, isTask ? 'reveal-block' : 'open-card'), ...wording(primary) }),
        onClick: primary === null ? undefined : () => isTask ? deps.onOpenTask?.(primary.id) : deps.onOpenCard?.(primary.id) }}
      menuLabel={`Actions for ${row.title}`}
      menu={remove === null ? undefined : <DropdownMenuItem
        label={<span {...mark(MARKER.action, 'delete-card')} {...wording(remove)}>{remove.label ?? 'Delete terminal'}</span>}
        variant="destructive"
        onClick={() => deps.onDeleteCard?.(remove.id, { kind: 'anchor', anchor: { ref: sourceRef }, unavailable: 'surface-center' })} />} />
  </li>;
}

/** The desktop panel's painter, rebuilt per render: `delete-card` support is `onDeleteCard !== undefined`, a fact about this render. `open-card` and `reveal-block` are drawn with or without a callback. */
export function makeDesktopPainter(deps: DesktopPainterDeps): RowPainter<DesktopLeaf> {
  const deleteSupport: ActionSupport = deps.onDeleteCard === undefined
    ? { supported: false, why: 'the host passed no onDeleteCard, so this render offers no delete' }
    : { supported: true };

  return {
    action: {
      'reveal-block': { supported: true },
      'open-card': { supported: true },
      'delete-card': deleteSupport,
    },

    row: (row) => {
      const activity = progressActivity(row);
      return {
        slot: 'row',
        activity,
        workingKind: progressWorkingKind(row),
        needsAttention: key => inventoryNeedsAttention(row, key),
        group: key => panelRowGroup(row, key),
        paint: moduleKey => moduleKey === 'tasks' ? taskRow(row, deps) : <ContextRow key={row.id} row={row}
          rowActivity={moduleKey === 'work' ? activity : row.activity ?? 'quiet'} deps={deps} />,
      };
    },

    empty: (text) => ({
      slot: 'empty',
      activity: 'quiet',
      needsAttention: () => false,
      group: () => 'other',
      paint: (key) => <EmptyState key="empty" variant="compact" titleFieldMarker={FIELD.empty} {...inventoryEmptyContent(key, text)} />,
    }),

    module: (parts) => {
      const children = () => parts.children.map((leaf) => finish(leaf, parts.key));
      const rows = parts.children.every((leaf) => leaf.slot === 'row');
      const revealActivity = deps.onRevealActivitySource;
      const extraProgress = revealActivity === undefined ? [] : deps.extraProgressSources ?? [];
      const hasProgress = rows || extraProgress.length > 0;
      const progressKind = parts.children.some(leaf => leaf.slot === 'row' && leaf.activity === 'working' && leaf.workingKind === 'flow')
        || extraProgress.some(source => source.state === 'working' && source.kind !== 'task_waiting') ? 'flow' : 'watch';
      const progressState = parts.children.reduce<ActivityState>((top, leaf) =>
        leaf.slot === 'row' && activityOrder[leaf.activity] < activityOrder[top] ? leaf.activity : top,
      extraProgress.reduce<ActivityState>((top, source) =>
        activityOrder[source.state] < activityOrder[top] ? source.state : top, 'quiet'));
      const module = parts.key === 'work' ? <PanelModule key={parts.key} title={parts.title} bare
        moduleMarker={parts.key} titleFieldMarker={FIELD.moduleTitle}>
        <div data-nc-work-inventory="">
          {!hasProgress
            ? (deps.suppressEmpty ? <VisuallyHidden>{children()}</VisuallyHidden> : children())
            : <ContextGroup title={parts.title} collapsible companion="section"
              collapsedIndicator={activityOrder[progressState] <= activityOrder.working
                ? <ActivityIndicator state={progressState} workingKind={progressKind} spoken={activityLabelOf(progressState, progressKind)} /> : undefined}
              {...deps.progressDisclosure}>
              {open => open ? <ContextList companion aria-label="Execution progress">
                {rows && children()}
                {revealActivity !== undefined && extraProgress.map(source => <li key={source.id}>
                  <ContextItem icon="tasks" label={source.label}
                    companion={{ activity: source.state, suffix: progressSuffix(source.reason, source.state) ?? undefined }}
                    trailing={<ActivityIndicator state={source.state} workingKind={sourceWorkingKind(source.kind)} />}
                    buttonProps={{ 'aria-label': `${source.label} ${source.reason}`, title: `${source.label} · ${source.reason}`,
                      onClick: () => revealActivity(source) }} />
                </li>)}
              </ContextList> : null}
            </ContextGroup>}
        </div>
      </PanelModule> : parts.key === 'cards' ? <PanelModule key={parts.key} title={parts.title} bare
        moduleMarker={parts.key} titleFieldMarker={FIELD.moduleTitle}>
        <ContextGroup title={parts.title} collapsible="controls" companion="workbench" open={deps.workbenchDisclosure?.open ?? rows}
          onOpenChange={deps.workbenchDisclosure?.onOpenChange} secondaryAction={deps.cardsAction} actionVisibility="always">
          {open => open ?
            <div data-nc-terminal-inventory="">{rows ? <ContextList companion aria-label="Terminals">{children()}</ContextList> : children()}</div>
            : null}
        </ContextGroup>
      </PanelModule> : (
        <PanelModule
          key={parts.key}
          title={parts.title}
          revealActions
          action={deps.taskSummary
              ? <ListText tone="count" className={inventoryStyles.taskSummary} title={deps.taskSummary}>{deps.taskSummary}</ListText>
              : undefined}
          moduleMarker={parts.key}
          titleFieldMarker={FIELD.moduleTitle}
        >
          <div data-nc-task-inventory="">
          {!rows ? children() : <InventoryGroups
            groups={inventorySections(parts.children, leaf => {
              if (leaf.slot === 'module') throw new Error('Nested inventory module');
              return leaf.group(parts.key);
            }, leaf => leaf.slot !== 'module' && leaf.needsAttention(parts.key))}
            noun="task"
            renderRows={leaves => <ul className={inventoryStyles.tasks}>{leaves.map(leaf => finish(leaf, parts.key))}</ul>}
          />}
          </div>
        </PanelModule>
      );
      return {
        slot: 'module',
        node: parts.key === 'work' && !hasProgress && deps.suppressEmpty
          ? <VisuallyHidden key={parts.key} as="div" aria-hidden="true">{module}</VisuallyHidden>
          : module,
      };
    },
  };
}

/** Resolve one of a module's children against the module it landed in. A module leaf here means the traversal changed shape, so it throws. */
function finish(leaf: DesktopLeaf, moduleKey: RowModuleView['key']): ReactNode {
  if (leaf.slot === 'module') {
    throw new Error(`paintModule handed the ${moduleKey} module a module leaf as a child`);
  }
  return leaf.paint(moduleKey);
}

/** `paintPanel`, unwrapped into nodes the page can render. It reads no key, so it cannot re-bind one to the view's order. */
export function paintDesktopPanel(
  painter: RowPainter<DesktopLeaf>,
  view: TrackPageView,
): readonly ReactNode[] {
  return paintPanel(painter, view).map((leaf) => {
    if (leaf.slot !== 'module') {
      throw new Error(`paintPanel returned a ${leaf.slot} leaf where a module was due`);
    }
    return leaf.node;
  });
}
