import { Select } from '@base-ui/react/select';
import type { CSSProperties } from 'react';
import { Icon, type IconName } from '../icon/public.tsx';
import { LayerDepthProvider } from '../layer/public.tsx';
import { overlayStyles as overlay, useOverlay, useOverlayLift } from '../overlay/surface.ts';
import { useState } from '../state/public.ts';
import styles from './select.module.css';

export function Selector({ label, options, value, onChange, width, isDisabled, disabledMessage }: {
  label: string;
  options: readonly { value: string; label: string; icon?: IconName }[];
  value: string;
  onChange: (value: string) => void;
  width?: CSSProperties['width'];
  isDisabled?: boolean;
  disabledMessage?: string;
}) {
  const [open, setOpen] = useState(false);
  if (isDisabled && open) setOpen(false);
  const showing = open && !isDisabled;
  const surface = useOverlay(showing);
  useOverlayLift(showing, surface);
  return <Select.Root items={options} value={value} readOnly={isDisabled} modal={false}
    open={showing} onOpenChange={(next, details) => { if (surface.canDismiss(details) && !isDisabled) setOpen(next); }}
    onValueChange={(next) => { if (next !== null) onChange(next); }}>
    <Select.Trigger ref={surface.setTrigger} className={styles.trigger} style={{ inlineSize: width }} aria-label={label}
      aria-disabled={isDisabled || undefined} title={isDisabled ? disabledMessage : undefined}>
      <Select.Value className={styles.value} />
      <Select.Icon><Icon name="chevron-down" size="sm" /></Select.Icon>
    </Select.Trigger>
    <LayerDepthProvider>
      <Select.Portal container={surface.container}>
        <Select.Positioner ref={surface.positioner} inert={!showing} aria-hidden={!showing || undefined} positionMethod="fixed" className={overlay.positioner} align="start" alignItemWithTrigger={false}>
          <Select.Popup ref={surface.setPopup} className={`${overlay.paper} ${styles.popup}`}>
            <Select.List>
              {options.map(option => <Select.Item key={option.value} value={option.value} label={option.label} className={overlay.item}>
                {option.icon && <Icon name={option.icon} size="sm" />}
                <Select.ItemText className={styles.value}>{option.label}</Select.ItemText>
                <Select.ItemIndicator className={styles.selected}><Icon name="check" size="sm" /></Select.ItemIndicator>
              </Select.Item>)}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </LayerDepthProvider>
  </Select.Root>;
}
