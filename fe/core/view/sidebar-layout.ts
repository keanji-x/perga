// Browser-independent sidebar presentation order. Membership stays with each owner.
export type SidebarSectionId = 'focus' | 'pinned' | 'areas';
export type SidebarGroupId = SidebarSectionId | `area:${string}`;
export type SidebarOrderScope = 'sections' | 'areas';
export type SidebarMove = 'up' | 'down';

export const SIDEBAR_SECTION_IDS: readonly SidebarSectionId[] = Object.freeze(['focus', 'pinned', 'areas']);

/** Retain saved positions, drop stale/duplicate IDs and append newly registered groups. */
export function sidebarOrder<T extends string>(available: readonly T[], saved: unknown): T[] {
  const ids = new Set(available);
  const ordered: T[] = [];
  if (Array.isArray(saved) && saved.every((id) => typeof id === 'string')) {
    for (const id of saved) {
      if (ids.delete(id as T)) ordered.push(id as T);
    }
  }
  for (const id of available) if (ids.delete(id)) ordered.push(id);
  return ordered;
}

/** Move by one step or to a final visible index. Hidden groups retain their slots. */
export function moveSidebarGroup<T extends string>(order: readonly T[], visible: readonly T[], id: T, target: SidebarMove | number): T[] {
  const shown = new Set(visible);
  const siblings = order.filter(key => shown.has(key));
  const from = siblings.indexOf(id);
  const to = typeof target === 'number' ? target : from + (target === 'up' ? -1 : 1);
  if (from < 0 || !Number.isInteger(to) || to < 0 || to >= siblings.length || from === to) return [...order];
  siblings.splice(from, 1);
  siblings.splice(to, 0, id);
  let index = 0;
  return order.map(key => shown.has(key) ? siblings[index++] : key);
}
