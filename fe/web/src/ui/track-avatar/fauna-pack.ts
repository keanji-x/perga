// Curated built-in monochrome fauna & birds avatar pack.
// Pure UI asset catalog: extensible for future custom user image packs (mask or full-color image).
import bearSrc from './assets/bear.png';
import butterflySrc from './assets/butterfly.png';
import catSrc from './assets/cat.png';
import craneSrc from './assets/crane.png';
import crowSrc from './assets/crow.png';
import dragonflySrc from './assets/dragonfly.png';
import elephantSrc from './assets/elephant.png';
import foxSrc from './assets/fox.png';
import hedgehogSrc from './assets/hedgehog.png';
import horseSrc from './assets/horse.png';
import houndSrc from './assets/hound.png';
import kingfisherSrc from './assets/kingfisher.png';
import koiSrc from './assets/koi.png';
import octopusSrc from './assets/octopus.png';
import owlSrc from './assets/owl.png';
import penguinSrc from './assets/penguin.png';
import rabbitSrc from './assets/rabbit.png';
import seahorseSrc from './assets/seahorse.png';
import snailSrc from './assets/snail.png';
import sparrowSrc from './assets/sparrow.png';
import squirrelSrc from './assets/squirrel.png';
import stagSrc from './assets/stag.png';
import swallowSrc from './assets/swallow.png';
import swanSrc from './assets/swan.png';
import turtleSrc from './assets/turtle.png';
import whaleSrc from './assets/whale.png';
import wolfSrc from './assets/wolf.png';

export type TrackAvatarAsset = Readonly<{
  id: string;
  label: string;
  kind: 'mask' | 'image';
  src: string;
}>;

export type TrackAvatarPack = Readonly<{
  id: string;
  label: string;
  items: readonly TrackAvatarAsset[];
}>;

/** Built-in default fauna & birds silhouette pack (27 distinct monochrome ink masks). */
export function defaultFaunaPack(): TrackAvatarPack {
  return Object.freeze({
    id: 'fauna-ink',
    label: 'Fauna & Birds',
    items: Object.freeze([
      Object.freeze({ id: 'owl', label: 'Owl', kind: 'mask' as const, src: owlSrc }),
      Object.freeze({ id: 'swallow', label: 'Swallow', kind: 'mask' as const, src: swallowSrc }),
      Object.freeze({ id: 'fox', label: 'Fox', kind: 'mask' as const, src: foxSrc }),
      Object.freeze({ id: 'crane', label: 'Crane', kind: 'mask' as const, src: craneSrc }),
      Object.freeze({ id: 'cat', label: 'Cat', kind: 'mask' as const, src: catSrc }),
      Object.freeze({ id: 'whale', label: 'Whale', kind: 'mask' as const, src: whaleSrc }),
      Object.freeze({ id: 'stag', label: 'Stag', kind: 'mask' as const, src: stagSrc }),
      Object.freeze({ id: 'rabbit', label: 'Rabbit', kind: 'mask' as const, src: rabbitSrc }),
      Object.freeze({ id: 'koi', label: 'Koi', kind: 'mask' as const, src: koiSrc }),
      Object.freeze({ id: 'swan', label: 'Swan', kind: 'mask' as const, src: swanSrc }),
      Object.freeze({ id: 'turtle', label: 'Sea turtle', kind: 'mask' as const, src: turtleSrc }),
      Object.freeze({ id: 'squirrel', label: 'Squirrel', kind: 'mask' as const, src: squirrelSrc }),
      Object.freeze({ id: 'kingfisher', label: 'Kingfisher', kind: 'mask' as const, src: kingfisherSrc }),
      Object.freeze({ id: 'penguin', label: 'Penguin', kind: 'mask' as const, src: penguinSrc }),
      Object.freeze({ id: 'octopus', label: 'Octopus', kind: 'mask' as const, src: octopusSrc }),
      Object.freeze({ id: 'crow', label: 'Raven', kind: 'mask' as const, src: crowSrc }),
      Object.freeze({ id: 'hedgehog', label: 'Hedgehog', kind: 'mask' as const, src: hedgehogSrc }),
      Object.freeze({ id: 'butterfly', label: 'Butterfly', kind: 'mask' as const, src: butterflySrc }),
      Object.freeze({ id: 'elephant', label: 'Elephant', kind: 'mask' as const, src: elephantSrc }),
      Object.freeze({ id: 'seahorse', label: 'Seahorse', kind: 'mask' as const, src: seahorseSrc }),
      Object.freeze({ id: 'hound', label: 'Sighthound', kind: 'mask' as const, src: houndSrc }),
      Object.freeze({ id: 'bear', label: 'Bear', kind: 'mask' as const, src: bearSrc }),
      Object.freeze({ id: 'dragonfly', label: 'Dragonfly', kind: 'mask' as const, src: dragonflySrc }),
      Object.freeze({ id: 'sparrow', label: 'Sparrow', kind: 'mask' as const, src: sparrowSrc }),
      Object.freeze({ id: 'snail', label: 'Snail', kind: 'mask' as const, src: snailSrc }),
      Object.freeze({ id: 'wolf', label: 'Wolf', kind: 'mask' as const, src: wolfSrc }),
      Object.freeze({ id: 'horse', label: 'Horse', kind: 'mask' as const, src: horseSrc }),
    ]),
  });
}

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Resolves the effective non-empty avatar pack, falling back to the built-in fauna pack. */
export function resolveTrackAvatarPack(pack?: TrackAvatarPack): TrackAvatarPack {
  return pack !== undefined && pack.items.length > 0 ? pack : defaultFaunaPack();
}

/** Deterministically maps a stable identifier to one asset from the active pack. */
export function selectTrackAvatar(
  seed: string,
  pack?: TrackAvatarPack,
): TrackAvatarAsset {
  const resolved = resolveTrackAvatarPack(pack);
  return resolved.items[fnv1a(seed) % resolved.items.length];
}
