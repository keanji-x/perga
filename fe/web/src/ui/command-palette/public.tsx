import { useEffect, useRef, type ComponentPropsWithRef, type ReactNode } from 'react';
import styles from './command-palette.module.css';

type InputProps = Omit<ComponentPropsWithRef<'input'>, 'className' | 'onChange' | 'type'> & {
  label: string;
  'aria-controls': string;
  'aria-expanded': boolean;
  onValueChange: (value: string) => void;
  endContent?: ReactNode;
};

/** The caller owns keyboard selection. DOM focus stays in the combobox. */
export function CommandPaletteInput({
  label, onValueChange, endContent, 'aria-controls': controls, 'aria-expanded': expanded, ...props
}: InputProps) {
  return <div className={styles.field}>
    <input {...props} className={styles.input} type="text" role="combobox" autoCorrect="off" enterKeyHint="search"
      aria-label={label} aria-controls={controls} aria-expanded={expanded} aria-autocomplete="list" onChange={event => onValueChange(event.currentTarget.value)} />
    {endContent}
  </div>;
}

export function CommandPaletteList({ label, ...props }: Omit<ComponentPropsWithRef<'div'>, 'className'> & { label: string }) {
  return <div {...props} className={styles.list} role="listbox" aria-label={label} />;
}

export function CommandPaletteGroup({ heading, children }: { heading: string; children: ReactNode }) {
  return <div className={styles.group} role="group" aria-label={heading}>
    <div className={styles.heading} aria-hidden="true">{heading}</div>
    {children}
  </div>;
}

export function CommandPaletteItem({ active, className, id, ...props }:
  Omit<ComponentPropsWithRef<'div'>, 'ref'> & { active: boolean; id: string }) {
  const item = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) item.current?.scrollIntoView?.({ block: 'nearest' });
  }, [active, id]);

  return <div {...props} ref={item} id={id} role="option" tabIndex={-1} aria-selected={active}
    className={[styles.option, className].filter(Boolean).join(' ')}
    onMouseDown={event => event.preventDefault()} />;
}

export function CommandPaletteEmpty({ children }: { children: ReactNode }) {
  return <div className={styles.empty} role="status">{children}</div>;
}

export function CommandPaletteFooter({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={[styles.footer, className].filter(Boolean).join(' ')}>{children}</div>;
}

export function MatchedText({ text, positions, offset = 0 }: Readonly<{
  text: string; positions: ReadonlySet<number>; offset?: number;
}>) {
  if (positions.size === 0) return text;
  const runs: { start: number; text: string; matched: boolean }[] = [];
  let start = offset;
  for (const character of text) {
    const matched = positions.has(start) || (character.length === 2 && positions.has(start + 1));
    const last = runs.at(-1);
    if (last?.matched === matched) last.text += character;
    else runs.push({ start, text: character, matched });
    start += character.length;
  }
  return runs.map(run => run.matched ? <mark key={run.start}>{run.text}</mark> : run.text);
}
