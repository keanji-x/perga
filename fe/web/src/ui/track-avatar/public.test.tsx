// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultFaunaPack, selectTrackAvatar, TrackAvatar, type TrackAvatarPack } from './public.tsx';

afterEach(cleanup);

describe('selectTrackAvatar', () => {
  it('provides 27 distinct built-in monochrome fauna mask assets', () => {
    const pack = defaultFaunaPack();
    expect(pack.items).toHaveLength(27);
    const ids = new Set(pack.items.map((item) => item.id));
    expect(ids.size).toBe(27);
    for (const item of pack.items) {
      expect(item.kind).toBe('mask');
      expect(item.src.length).toBeGreaterThan(0);
    }
  });

  it('is deterministic for the same seed and distributes across the pack', () => {
    const first = selectTrackAvatar('trk_2782a9b3fd4e4e2dbc7326d74dad411b');
    const second = selectTrackAvatar('trk_2782a9b3fd4e4e2dbc7326d74dad411b');
    expect(first).toEqual(second);

    const seen = new Set(
      Array.from({ length: 120 }, (_, i) => selectTrackAvatar(`trk_sample_${i}`).id),
    );
    expect(seen.size).toBeGreaterThanOrEqual(22);
  });

  it('supports custom image packs seamlessly and falls back if a pack is empty', () => {
    const customPack: TrackAvatarPack = Object.freeze({
      id: 'custom-photos',
      label: 'Custom Photos',
      items: Object.freeze([
        Object.freeze({ id: 'one', label: 'One', kind: 'image' as const, src: '/custom/one.webp' }),
      ]),
    });
    expect(selectTrackAvatar('any-track', customPack)).toEqual(customPack.items[0]);

    const emptyPack: TrackAvatarPack = Object.freeze({ id: 'empty', label: 'Empty', items: Object.freeze([]) });
    expect(defaultFaunaPack().items).toContainEqual(selectTrackAvatar('any-track', emptyPack));
    expect(defaultFaunaPack().items).toContainEqual(selectTrackAvatar(''));
  });
});

describe('TrackAvatar component', () => {
  it('renders a decorative aria-hidden monochrome mask emblem with sizing metadata', () => {
    const view = render(<TrackAvatar seed="trk_demo_1" size={22} />);
    const root = view.container.querySelector<HTMLElement>('[data-nc-track-avatar]');
    expect(root).not.toBeNull();
    expect(root!.getAttribute('aria-hidden')).toBe('true');
    expect(root!.getAttribute('data-nc-avatar-pack')).toBe('fauna-ink');
    expect(root!.style.inlineSize).toBe('22px');
    expect(root!.style.blockSize).toBe('22px');
    expect(root!.querySelector('img')).toBeNull();
  });

  it('reports the fallback pack id when given an empty custom pack', () => {
    const emptyPack: TrackAvatarPack = Object.freeze({ id: 'empty-pack', label: 'Empty', items: Object.freeze([]) });
    const view = render(<TrackAvatar seed="trk_demo_empty" pack={emptyPack} />);
    const root = view.container.querySelector<HTMLElement>('[data-nc-track-avatar]');
    expect(root).not.toBeNull();
    expect(root!.getAttribute('data-nc-avatar-pack')).toBe('fauna-ink');
  });

  it('renders an image element when given a full-color custom image pack', () => {
    const customPack: TrackAvatarPack = Object.freeze({
      id: 'custom',
      label: 'Custom',
      items: Object.freeze([
        Object.freeze({ id: 'photo-1', label: 'Photo', kind: 'image' as const, src: '/custom/a.png' }),
      ]),
    });
    const view = render(<TrackAvatar seed="trk_demo_2" size={24} pack={customPack} />);
    const img = view.container.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('/custom/a.png');
    expect(img!.getAttribute('alt')).toBe('');
  });
});
