import type { ReactNode } from 'react';
import styles from './composer.module.css';

/** Writing surface and toolbar slots. The owner controls drafts and submission. */
export function Composer({ className, drawer, headerActions, input, footerActions, sendActions, sendButton, leading }: Readonly<{
  className?: string;
  drawer?: ReactNode;
  headerActions?: ReactNode;
  input: ReactNode;
  footerActions?: ReactNode;
  sendActions?: ReactNode;
  sendButton: ReactNode;
  leading?: ReactNode;
}>) {
  return <div className={[styles.composer, className].filter(Boolean).join(' ')}>
    {drawer}
    <div className={styles.surface} data-nc-composer-surface="">
      {headerActions != null && <div className={styles.header} data-nc-composer-header="">{headerActions}</div>}
      {leading != null && <div data-nc-composer-leading="">{leading}</div>}
      <div className={styles.inputSlot} data-nc-composer-input-slot="">{input}</div>
      <div className={styles.footer} data-nc-composer-footer="">
        <div className={styles.footerActions} data-nc-composer-tools="">{footerActions}</div>
        <div className={styles.sendActions} data-nc-composer-send="">
          {sendActions}
          <span className={styles.sendButtonSlot} data-nc-composer-send-button="">{sendButton}</span>
        </div>
      </div>
    </div>
  </div>;
}
