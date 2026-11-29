export type Placement = 'above' | 'below' | 'start' | 'end';
export type Alignment = 'start' | 'center' | 'end';

const sides = Object.freeze({ above: 'top', below: 'bottom', start: 'inline-start', end: 'inline-end' } as const);

export function overlaySide(placement: Placement) {
  return sides[placement];
}
