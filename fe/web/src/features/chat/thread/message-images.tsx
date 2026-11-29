import { useMemo } from 'react';
import type { PlannerAttachment } from '../../../../../core/domain/presentation-types.ts';
import { usePortalLightbox } from '../../../ui/lightbox/public.tsx';
import styles from './thread.module.css';

export function MessageImages({ attachments, edited = false }: {
  attachments: readonly PlannerAttachment[];
  edited?: boolean;
}) {
  const media = useMemo(() => attachments.map(image => ({ src: image.url, alt: '' })), [attachments]);
  const lightbox = usePortalLightbox(media);

  return <>
    <ul className={styles.attachments} data-nc-turn-attachments="" {...(edited ? { 'data-nc-editing': '' } : {})}>
      {attachments.map((image, index) => (
        <li key={`${index}:${image.id}`} className={styles.attachment}>
          <button
            type="button"
            className={styles.attachmentButton}
            aria-haspopup="dialog"
            aria-label={`Image ${index + 1} of ${media.length}`}
            onClick={event => lightbox.open(index, event.currentTarget)}
          >
            <img src={image.url} alt="" />
          </button>
        </li>
      ))}
    </ul>
    {lightbox.portal}
  </>;
}
