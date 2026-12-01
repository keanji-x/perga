import type { ComponentPropsWithoutRef } from 'react';
import styles from './layout.module.css';

type Gap = 0 | 1 | 2 | 3;

export function HStack({
  gap = 0, align, justify, wrap, className, ...props
}: ComponentPropsWithoutRef<'div'> & {
  gap?: Gap;
  align?: 'center';
  justify?: 'between' | 'end';
  wrap?: 'wrap';
}) {
  return <div {...props} className={[styles.stack, styles[`gap${gap}`], align && styles.center,
    justify && styles[justify], wrap && styles.wrap, className].filter(Boolean).join(' ')} />;
}

type VStackProps = (
  | ({ as?: 'div' } & ComponentPropsWithoutRef<'div'>)
  | ({ as: 'form' } & ComponentPropsWithoutRef<'form'>)
) & { gap?: Gap };

export function VStack({ gap = 0, className, ...props }: VStackProps) {
  const classes = [styles.stack, styles.vertical, styles[`gap${gap}`], className].filter(Boolean).join(' ');
  if (props.as === 'form') {
    const { as: Element, ...formProps } = props;
    return <Element {...formProps} className={classes} />;
  }
  const { as: Element = 'div', ...divProps } = props;
  return <Element {...divProps} className={classes} />;
}
