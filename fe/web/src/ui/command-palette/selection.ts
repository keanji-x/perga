import { useId, useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { isImeKeyEvent } from '../utils/public.ts';

/** Keeps DOM focus in the combobox. The caller supplies the current index and owns activation. */
export function useCommandPaletteSelection({ count, selected, enabled = true, select }: Readonly<{
  count: number;
  selected: number;
  enabled?: boolean;
  select: (index: number) => void;
}>) {
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<Readonly<{ x: number; y: number }> | null>(null);
  const optionId = (index: number) => `${listId}-${index}`;

  /** Returns true when navigation or IME owns the key. */
  const moveSelection = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKeyEvent(event.nativeEvent)) return true;
    const key = event.key.toLowerCase();
    const ctrl = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    const step = key === 'arrowdown' || (ctrl && key === 'n') ? 1 : key === 'arrowup' || (ctrl && key === 'p') ? -1 : 0;
    if (step !== 0) {
      event.preventDefault();
      if (count > 0 && enabled) {
        select(selected < 0 ? (step > 0 ? 0 : count - 1) : (selected + step + count) % count);
      }
      return true;
    }
    if (key === 'pageup' || key === 'pagedown') {
      event.preventDefault();
      if (selected >= 0 && enabled) {
        const rowHeight = document.getElementById(optionId(selected))?.offsetHeight || 1;
        const page = Math.max(1, Math.floor((listRef.current?.clientHeight ?? 0) / rowHeight));
        select(Math.max(0, Math.min(count - 1, selected + (key === 'pageup' ? -page : page))));
      }
      return true;
    }
    return false;
  };

  const pointAt = (event: MouseEvent, index: number) => {
    const { clientX: x, clientY: y, movementX, movementY } = event;
    if ((movementX === 0 && movementY === 0) || (pointer.current?.x === x && pointer.current.y === y)) return;
    pointer.current = { x, y };
    select(index);
  };

  return { listId, listRef, optionId, moveSelection, pointAt };
}
