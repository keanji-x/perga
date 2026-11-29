import { HStack } from '../layout/public.tsx';
import { Banner } from '../banner/public.tsx';
import { useMemo } from 'react';
import { AttachmentThumbnail } from './thumbnail.tsx';
import { usePortalLightbox } from '../lightbox/public.tsx';
import styles from './composer-attachments.module.css';

export type ComposerAttachmentItem = Readonly<{
  id: string;
  url: string;
  label?: string;
}>;

/**
 * Floating thumbnail strip rendered directly above the composer without an outer
 * collapsible card, with a portal Lightbox preview (with zoom) on click.
 */
export function ComposerAttachmentStrip({
  items,
  error = null,
  onRemove,
  disabled = false,
}: Readonly<{
  items: readonly ComposerAttachmentItem[];
  error?: string | null;
  onRemove?: (id: string) => void;
  disabled?: boolean;
}>) {
  const media = useMemo(
    () => items.map((item, index) => ({ src: item.url, alt: item.label ?? `Image ${index + 1}` })),
    [items],
  );
  const lightbox = usePortalLightbox(media);

  if (items.length === 0 && (error === null || error === undefined)) return null;

  return (
    <div className={styles.strip} data-nc-attachment-strip="">
      {items.length > 0 && (
        <HStack gap={2} wrap="wrap" data-nc-attachments="">
          {items.map((item, index) => (
            <AttachmentThumbnail
              key={item.id}
              src={item.url}
              label={item.label ?? `Image ${index + 1}`}
              onOpen={trigger => lightbox.open(index, trigger)}
              onRemove={disabled || onRemove === undefined ? undefined : () => onRemove(item.id)}
            />
          ))}
        </HStack>
      )}
      {error !== null && error !== undefined && (
        <Banner
          status="error"
          role="alert"
          title="That image was not attached"
          description={error}
        />
      )}
      {lightbox.portal}
    </div>
  );
}
