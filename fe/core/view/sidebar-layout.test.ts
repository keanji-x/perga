import { describe, expect, it } from 'vitest';
import { moveSidebarGroup, sidebarOrder } from './sidebar-layout.js';

describe('sidebar presentation order', () => {
  it('never loses new groups when saved order contains stale or repeated IDs', () => {
    expect(sidebarOrder(['a', 'b', 'new'], ['b', 'deleted', 'b', 'a'])).toEqual(['b', 'a', 'new']);
  });
  it('uses registered order for malformed storage', () => {
    for (const saved of [null, false, {}, 'a', ['a', 2]]) expect(sidebarOrder(['a', 'b'], saved)).toEqual(['a', 'b']);
  });
  it('keeps hidden slots and swaps only the requested visible siblings', () => {
    const source = ['a', 'hidden', 'b', 'c'];
    expect(moveSidebarGroup(source, ['a', 'b', 'c'], 'a', 'down')).toEqual(['b', 'hidden', 'a', 'c']);
    expect(moveSidebarGroup(source, ['a', 'b', 'c'], 'c', 'up')).toEqual(['a', 'hidden', 'c', 'b']);
    expect(source).toEqual(['a', 'hidden', 'b', 'c']);
  });
  it('moves across visible siblings in either direction without moving hidden slots', () => {
    const source = ['a', 'hidden', 'b', 'c', 'd'];
    const moved = moveSidebarGroup(source, ['a', 'b', 'c', 'd'], 'd', 0);
    expect(moved).toEqual(['d', 'hidden', 'a', 'b', 'c']);
    expect(moveSidebarGroup(moved, ['d', 'a', 'b', 'c'], 'd', 3)).toEqual(source);
    expect(moveSidebarGroup(source, ['a', 'b', 'c', 'd'], 'a', 2)).toEqual(['b', 'hidden', 'c', 'a', 'd']);
  });
  it('does not move past either boundary or move an unavailable ID', () => {
    for (const [id, target] of [['a', 'up'], ['b', 'down'], ['deleted', 'down'], ['a', 2], ['b', -1], ['b', NaN], ['b', 0.5]] as const) {
      expect(moveSidebarGroup(['a', 'b'], ['a', 'b'], id, target)).toEqual(['a', 'b']);
    }
  });
});
