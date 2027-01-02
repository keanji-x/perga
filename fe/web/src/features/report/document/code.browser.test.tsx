import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ReportDocument } from './public.tsx';

afterEach(cleanup);

it('renders a highlighted static fence through the real report renderer', async () => {
  const report = { pinnedMarkdown: '', pinnedRev: 0, summary: '', body: '```rust\nfn main() {}\n```', blocks: null };
  const { container } = render(<ReportDocument report={report} empty={null} />);
  await screen.findByText('Rust');
  const code = container.querySelector('[data-nc-code-status="ready"][data-nc-code-language="rust"] pre > code')!;
  expect(code.textContent).toBe('fn main() {}');
  expect(screen.getByText('fn').classList.contains('tok-keyword')).toBe(true);
  expect(screen.queryByRole('textbox', { name: 'Code' })).toBeNull();
});
