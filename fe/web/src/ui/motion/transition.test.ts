import { afterEach, expect, it } from 'vitest';
import { readMotionTransition } from '../../../../tools/vitest/read-motion-transition.ts';

function surface() {
  const element = document.createElement('div');
  element.style.cssText = '--motion-quick:100ms;--motion-slow:1s;--ease-feedback:cubic-bezier(.2,0,0,1);--ease-emphasis:cubic-bezier(.4,0,.2,1)';
  document.body.append(element);
  return element;
}
afterEach(() => { document.body.replaceChildren(); });

it('reads feedback and emphasis from declared recipes', () => {
  const element = surface();
  expect(readMotionTransition(element, 'feedback')).toEqual({ duration: .1, ease: [.2, 0, 0, 1] });
  expect(readMotionTransition(element, 'emphasis')).toEqual({ duration: 1, ease: [.4, 0, .2, 1] });
});

it('honors local token overrides including millisecond durations', () => {
  const element = surface();
  element.style.setProperty('--motion-quick', '120ms');
  element.style.setProperty('--ease-feedback', 'cubic-bezier(0, -1, 1, 2)');
  expect(readMotionTransition(element, 'feedback')).toEqual({ duration: .12, ease: [0, -1, 1, 2] });
});

it.each(['', '250', '-1s', 'Infinitys'])('rejects an invalid duration %j instead of falling back', value => {
  const element = surface();
  element.style.setProperty('--motion-quick', value);
  expect(() => readMotionTransition(element, 'feedback')).toThrow('Invalid motion tokens');
});

it.each(['', 'ease', 'cubic-bezier(0,1,1)', 'cubic-bezier(-1,0,1,1)', 'cubic-bezier(0,0,2,1)', 'cubic-bezier(0,NaN,1,1)', 'cubic-bezier(,1,1,1)', 'cubic-bezier(0,0x1,1,1)'])('rejects an invalid curve %j', value => {
  const element = surface();
  element.style.setProperty('--ease-feedback', value);
  expect(() => readMotionTransition(element, 'feedback')).toThrow('Invalid motion tokens');
});
