import { Popover } from '@base-ui/react/popover';
import { Fragment, useLayoutEffect, type RefObject } from 'react';
import { LayerDepthProvider } from '../layer/public.tsx';
import { overlayStyles, useOverlay, useOverlayLift } from '../overlay/surface.ts';
import { groupOptions, type ComposerOption } from './trigger.ts';
import styles from './composer.module.css';

function optionGroups(options: readonly ComposerOption[]) {
  return groupOptions(options.map((option, index) => ({ option, index })), entry => entry.option.group);
}

export function ComposerSuggestions({ side, editor, id, label, options, highlighted, onHighlight, onPick, onDismiss, children }: {
  side: 'top' | 'bottom';
  editor: RefObject<HTMLDivElement | null>;
  id: string;
  label: string;
  options: readonly ComposerOption[];
  highlighted: number;
  onHighlight: (index: number) => void;
  onPick: (option: ComposerOption) => void;
  onDismiss: () => void;
  children: React.ReactNode;
}) {
  const surface = useOverlay(true);
  useOverlayLift(true, surface);
  const { setTrigger, popup } = surface;
  useLayoutEffect(() => { setTrigger(editor.current); }, [editor, setTrigger]);
  useLayoutEffect(() => {
    const option = popup.current?.querySelector<HTMLElement>('[data-nc-highlighted]');
    const list = option?.closest<HTMLElement>('[role="listbox"]');
    if (option == null || list == null) return;
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [highlighted, options, popup]);

  return <Popover.Root open onOpenChange={(open, details) => {
    if (!open && surface.canDismiss(details) && !editor.current?.contains(details.event.target as Node)) onDismiss();
  }}>
    <LayerDepthProvider>
      <Popover.Portal container={surface.container}>
        <Popover.Positioner anchor={() => editor.current?.closest('[data-nc-composer-surface]') ?? editor.current} side={side} align="start" positionMethod="fixed" className={overlayStyles.positioner}>
          <Popover.Popup ref={surface.setPopup} initialFocus={false} finalFocus={false}
            className={`${overlayStyles.paper} ${styles.suggestions}`} data-nc-composer-suggestions="">
            <div role="listbox" aria-label={label} id={id} className={styles.listbox}>
              {children}
              {[...optionGroups(options)].map(([group, entries]) => {
                const rows = entries.map(({ option, index }) => (
                  <button type="button" tabIndex={-1} key={option.id} id={`${id}-${index}`} role="option" aria-selected={index === highlighted}
                    data-nc-highlighted={index === highlighted ? '' : undefined}
                    className={`${overlayStyles.item} ${styles.option}`}
                    onMouseDown={event => { event.preventDefault(); }} onMouseMove={() => onHighlight(index)} onClick={() => onPick(option)}>
                    {option.content ?? option.label}
                  </button>
                ));
                return group === undefined ? <Fragment key="ungrouped">{rows}</Fragment>
                  : <div key={group} role="group" aria-label={group}>
                    <div className={styles.optionHeading} aria-hidden="true">{group}</div>
                    {rows}
                  </div>;
              })}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </LayerDepthProvider>
  </Popover.Root>;
}
