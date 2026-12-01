import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EllipsizedText } from './public.tsx';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('mounts and updates the label without measuring it or creating a resize observer', () => {
  const scrollWidth = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(120);
  const clientWidth = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(40);
  const createObserver = vi.fn();
  class TrackedResizeObserver extends ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      createObserver();
    }
  }
  vi.stubGlobal('ResizeObserver', TrackedResizeObserver);

  const view = render(<EllipsizedText>First label</EllipsizedText>);
  view.rerender(<EllipsizedText>Updated label</EllipsizedText>);

  expect(view.getByText('Updated label')).toBeDefined();
  expect(scrollWidth).not.toHaveBeenCalled();
  expect(clientWidth).not.toHaveBeenCalled();
  expect(createObserver).not.toHaveBeenCalled();
});
