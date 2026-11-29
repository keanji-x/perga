import { useId, type ComponentPropsWithRef, type ReactNode } from 'react';
import { isImeKeyEvent } from '../utils/public.ts';
import { VisuallyHidden } from '../visually-hidden/public.tsx';
import styles from './field.module.css';

type ControlProps = {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
};

type FieldDetails = {
  label: string;
  isLabelHidden?: boolean;
  description?: string;
  error?: string;
};

/** Labels a single control and gives it the IDs of any description and error. */
export function Field({
  id: controlId, label, description, error, isLabelHidden, children,
}: FieldDetails & { id?: string; children: (props: ControlProps) => ReactNode }) {
  const generatedId = useId();
  const id = controlId ?? generatedId;
  const hintId = description ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const fieldLabel = <label htmlFor={id} className={styles.label}>{label}</label>;

  return <div className={styles.field}>
    {isLabelHidden ? <VisuallyHidden>{fieldLabel}</VisuallyHidden> : fieldLabel}
    {children({ id, 'aria-describedby': [hintId, errorId].filter(Boolean).join(' ') || undefined, 'aria-invalid': errorId ? true : undefined })}
    {hintId && <div id={hintId} className={styles.description}>{description}</div>}
    {errorId && <div id={errorId} className={styles.error}>{error}</div>}
  </div>;
}

type TextInputProps = FieldDetails & Omit<ComponentPropsWithRef<'input'>, 'size' | 'onChange' | 'value'> & {
  variant?: 'boxed' | 'inline';
  size?: 'sm';
  isDisabled?: boolean;
  isRequired?: boolean;
  value: string;
  onChange: (value: string) => void;
  onEnter?: () => void;
};

export function TextInput({
  id, label, description, error, className, isLabelHidden, variant = 'boxed', size,
  isDisabled, isRequired, required, readOnly, ref, onChange, onKeyDown, onEnter,
  'aria-describedby': describedBy, 'aria-invalid': invalid, ...inputProps
}: TextInputProps) {
  return <Field id={id} label={label} description={description} error={error} isLabelHidden={isLabelHidden}>
    {control => <input {...inputProps} {...control} ref={ref}
      className={[styles.input, styles[variant], size === 'sm' && styles.small, className].filter(Boolean).join(' ')}
      required={required} readOnly={readOnly || isDisabled || undefined}
      aria-required={required || isRequired || undefined} aria-disabled={isDisabled || undefined}
      aria-invalid={control['aria-invalid'] ?? invalid}
      aria-describedby={[describedBy, control['aria-describedby']].filter(Boolean).join(' ') || undefined}
      onChange={event => { if (!isDisabled) onChange(event.currentTarget.value); }}
      onKeyDown={event => {
        if (isDisabled && event.key === 'Enter') event.preventDefault();
        else if (event.key === 'Enter' && !isImeKeyEvent(event.nativeEvent)) onEnter?.();
        onKeyDown?.(event);
      }} />}
  </Field>;
}
