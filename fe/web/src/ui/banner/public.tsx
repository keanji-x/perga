import { useRef, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { IconButton } from '../button/public.tsx';
import { Icon } from '../icon/public.tsx';
import styles from './banner.module.css';

type BannerProps = Omit<ComponentPropsWithoutRef<'div'>, 'title' | 'children'> & {
  status?: 'neutral' | 'info' | 'warning' | 'error';
  container?: 'div' | 'section';
  title: string;
  description?: ReactNode;
  endContent?: ReactNode;
  onDismiss?: () => void;
};

export function Banner({
  status = 'neutral', container: Container = 'div', title,
  description, endContent, onDismiss, onFocusCapture, role, className, ...props
}: BannerProps) {
  const previousFocus = useRef<HTMLElement | null>(null);
  return <Container {...props}
    onFocusCapture={event => {
      const previous = event.relatedTarget;
      if (!event.currentTarget.contains(previous)) {
        previousFocus.current = previous instanceof HTMLElement && previous.isConnected ? previous : null;
      }
      onFocusCapture?.(event);
    }}
    className={[styles.banner, status !== 'neutral' && styles[status], className].filter(Boolean).join(' ')}>
    <div className={styles.message} role={role ?? (status === 'error' || status === 'warning' ? 'alert' : 'status')}>
      <div className={styles.title}>{title}</div>
      {description != null && <div className={styles.description}>{description}</div>}
    </div>
    {endContent}
    {onDismiss !== undefined && <IconButton label={`Dismiss ${title}`} tooltip="Dismiss" variant="ghost" size="sm"
      icon={<Icon name="close" size="sm" />} onClick={() => {
        const target = previousFocus.current;
        onDismiss();
        if (target?.isConnected) target.focus({ preventScroll: true });
      }} />}
  </Container>;
}
