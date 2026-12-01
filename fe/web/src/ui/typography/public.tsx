import { Tooltip } from '../tooltip/public.tsx';
import { useRef, type HTMLAttributes } from 'react';
import styles from './typography.module.css';

export function SupportingText({ inheritColor = false, ...props }: Readonly<HTMLAttributes<HTMLSpanElement> & {
  inheritColor?: boolean;
}>) {
  return <span {...props} className={inheritColor ? styles.supporting : `${styles.supporting} ${styles.secondary}`} />;
}

/** Preserves the full label for keyboard and pointer users when its visual line clips. */
export function EllipsizedText({ children, className, tooltip = true, ...props }: Readonly<
  Omit<HTMLAttributes<HTMLSpanElement>, 'children'> & { children: string; tooltip?: boolean }
>) {
  const ref = useRef<HTMLSpanElement>(null);
  const text = <span {...props} ref={ref} className={[styles.ellipsis, className].filter(Boolean).join(' ')}>{children}</span>;
  return tooltip ? <Tooltip content={children} placement="below" canOpen={() => {
    const element = ref.current;
    return element !== null && element.scrollWidth > element.clientWidth;
  }}>{text}</Tooltip> : text;
}
