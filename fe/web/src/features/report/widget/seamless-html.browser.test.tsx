import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import rangeAxisHtml from '../../../../../../templates/equity-research/widgets/range-axis.html?raw';

declare module 'vitest/browser' {
  interface BrowserCommands {
    readReportWidgetBackground(title: string, selector: string): Promise<string>;
  }
}

afterEach(cleanup);

it.each(['light', 'dark'])('keeps the range axis transparent before receiving the %s theme', async scheme => {
  const title = 'Standalone range axis';
  render(<iframe title={title} srcDoc={rangeAxisHtml} style={{ colorScheme: scheme }} sandbox="allow-scripts" />);
  await expect.poll(() => commands.readReportWidgetBackground(title, 'body:has(.wrap)')).toBe('rgba(0, 0, 0, 0)');
  expect(await commands.readReportWidgetBackground(title, 'html')).toBe('rgba(0, 0, 0, 0)');
});
