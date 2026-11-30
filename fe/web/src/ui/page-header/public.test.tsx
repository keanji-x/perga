// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { PageHeader } from './public.tsx';

afterEach(cleanup);

it('renders the primary title row before optional secondary rows', () => {
  const view = render(<PageHeader title={<h1>Primary title</h1>} breadcrumb="Breadcrumb" identity="Identity" />);
  const header = view.container.querySelector('header')!;
  expect([...header.children].map((row) => row.textContent)).toEqual(['Primary title', 'Breadcrumb', 'Identity']);
});
