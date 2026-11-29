import { useCallback, type ComponentPropsWithRef, type ReactNode } from 'react';
import { useTooltip } from '@astryxdesign/core/Tooltip';
import { LoadingIndicator } from '../activity-indicator/loading-indicator.tsx';
import styles from './button.module.css';

type Variant = 'primary' | 'secondary' | 'tertiary' | 'ghost' | 'destructive';
type Size = 'sm' | 'md' | 'lg';

type ButtonProps = ComponentPropsWithRef<'button'> & {
  label: string;
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
  endContent?: ReactNode;
  isIconOnly?: boolean;
  isDisabled?: boolean;
  busy?: boolean;
  tooltip?: string;
};

/** A native button participates in the app's delegated DepthFeedback. Busy keeps focus and blocks activation. */
export function Button({
  label, variant = 'secondary', size = 'md', icon, endContent, isIconOnly = false,
  busy, disabled, isDisabled, tooltip, children, className, ref, type = 'button',
  onClick, onKeyDown, 'aria-label': ariaLabel, 'aria-describedby': describedBy,
  'aria-busy': ariaBusy, 'aria-disabled': ariaDisabled, ...props
}: ButtonProps) {
  const blocked = busy || disabled || isDisabled || ariaDisabled === true || ariaDisabled === 'true';
  const name = ariaLabel ?? (isIconOnly || busy || (children != null && children !== label) ? label : undefined);
  // Keep the existing hover, keyboard and touch tooltip behavior until its overlay migrates.
  const hasTooltip = tooltip !== undefined;
  const { ref: tooltipRef, describedBy: tooltipId, renderTooltip } = useTooltip({ isEnabled: hasTooltip });
  const attach = useCallback((node: HTMLButtonElement | null) => {
    const detachTooltip = hasTooltip ? tooltipRef(node) : undefined;
    const detachCaller = typeof ref === 'function' ? ref(node) : undefined;
    if (ref && typeof ref !== 'function') ref.current = node;
    return () => {
      detachTooltip?.();
      if (typeof detachCaller === 'function') detachCaller();
      else if (typeof ref === 'function') ref(null);
      else if (ref) ref.current = null;
    };
  }, [ref, hasTooltip, tooltipRef]);
  const description = tooltip !== undefined && tooltip !== (name ?? label)
    ? [describedBy, tooltipId].filter(Boolean).join(' ')
    : describedBy;

  return <>
    <button {...props} ref={attach} type={type} disabled={disabled}
      className={[styles.button, styles[variant], styles[size], isIconOnly && styles.iconOnly, className].filter(Boolean).join(' ')}
      aria-label={name} aria-describedby={description}
      aria-disabled={blocked || undefined} aria-busy={busy || ariaBusy || undefined}
      onClick={event => {
        if (blocked) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        onClick?.(event);
      }}
      onKeyDown={event => {
        if (blocked && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
        else onKeyDown?.(event);
      }}>
      <span className={busy ? `${styles.content} ${styles.contentHidden}` : styles.content}>
        {icon != null && <span className={styles.icon}>{icon}</span>}
        {!isIconOnly && <><span className={styles.label}>{children ?? label}</span>{endContent}</>}
      </span>
      {busy && <span className={styles.loading}><LoadingIndicator active /></span>}
    </button>
    {tooltip !== undefined && renderTooltip(tooltip)}
  </>;
}

type IconButtonProps = Omit<ButtonProps, 'children' | 'icon' | 'isIconOnly' | 'endContent'> & { icon: ReactNode };

export function IconButton(props: IconButtonProps) {
  return <Button {...props} isIconOnly />;
}

/** A navigation action uses the same visual treatment with native link behavior. */
export function ButtonLink({
  variant = 'secondary', size = 'md', className, children, ...props
}: ComponentPropsWithRef<'a'> & { href: string; children: ReactNode; variant?: Variant; size?: Size }) {
  return <a {...props} className={[styles.button, styles.link, styles[variant], styles[size], className].filter(Boolean).join(' ')}>{children}</a>;
}
