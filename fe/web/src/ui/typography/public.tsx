import { Tooltip } from '../tooltip/public.tsx';
import { useLayoutEffect, useRef, type HTMLAttributes } from 'react';
import { useState } from '../state/public.ts';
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
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!tooltip || element === null) return;
    const measure = () => setOverflowing(element.scrollWidth > element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [children, setOverflowing, tooltip]);
  const text = <span {...props} ref={ref} className={[styles.ellipsis, className].filter(Boolean).join(' ')}>{children}</span>;
  return tooltip ? <Tooltip content={children} placement="below" disabled={!overflowing}>{text}</Tooltip> : text;
}
