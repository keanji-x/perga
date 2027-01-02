import { useMemo, type CSSProperties } from 'react';
import {
  defaultFaunaPack,
  resolveTrackAvatarPack,
  selectTrackAvatar,
  type TrackAvatarAsset,
  type TrackAvatarPack,
} from './fauna-pack.ts';
import styles from './track-avatar.module.css';

export type TrackAvatarTone = 'default' | 'quiet' | 'closed';

export type TrackAvatarProps = Readonly<{
  /** Stable identifier seed (typically track.id). */
  seed: string;
  /** Rendered square size in CSS pixels. */
  size?: number;
  /** Active selection brightens ink density. */
  active?: boolean;
  /** Quiet and closed rows step down in ink density to let active work lead. */
  tone?: TrackAvatarTone;
  /** Optional pack override for future pack switcher or custom user packs. */
  pack?: TrackAvatarPack;
  className?: string;
}>;

export { defaultFaunaPack, resolveTrackAvatarPack, selectTrackAvatar, type TrackAvatarAsset, type TrackAvatarPack };

/** Pure decorative Track avatar emblem rendered via monochrome theme mask or image pack. */
export function TrackAvatar({
  seed,
  size = 22,
  active = false,
  tone = 'default',
  pack,
  className,
}: TrackAvatarProps) {
  const { packId, asset } = useMemo(() => {
    const effectivePack = resolveTrackAvatarPack(pack);
    return {
      packId: effectivePack.id,
      asset: selectTrackAvatar(seed, effectivePack),
    };
  }, [seed, pack]);

  const toneClass = tone === 'closed'
    ? styles.toneClosed
    : active
      ? styles.active
      : tone === 'quiet'
        ? styles.toneQuiet
        : '';

  const classes = [
    styles.avatar,
    toneClass,
    className ?? '',
  ].filter(Boolean).join(' ');

  const boxStyle: CSSProperties = {
    inlineSize: `${size}px`,
    blockSize: `${size}px`,
  };

  const maskUrl = `url(${JSON.stringify(asset.src)})`;
  const maskStyle: CSSProperties = asset.kind === 'mask'
    ? {
        maskImage: maskUrl,
        WebkitMaskImage: maskUrl,
      }
    : {};

  return (
    <span
      aria-hidden="true"
      data-nc-track-avatar={asset.id}
      data-nc-avatar-pack={packId}
      className={classes}
      style={boxStyle}
    >
      {asset.kind === 'mask' ? (
        <span className={styles.mask} style={maskStyle} />
      ) : (
        <img src={asset.src} alt="" className={styles.image} draggable={false} />
      )}
    </span>
  );
}
