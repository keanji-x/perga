import { z } from 'zod';
import { EDITORIAL_TONES } from './report-editorial.js';

export type ReportValuePath = Readonly<{ root: 'val' | 'data'; path: string }>;

export function isSafeReportValueKey(key: string): boolean {
  return key !== '__proto__' && key !== 'prototype' && key !== 'constructor';
}

export function isReportValuePath(path: string): boolean {
  return path.split('.').every((key) => /^[A-Za-z0-9_-]+$/.test(key) && isSafeReportValueKey(key));
}

export function parseReportValueBinding(binding: string): ReportValuePath | null {
  const colon = binding.indexOf(':');
  const root = binding.slice(0, colon);
  const path = binding.slice(colon + 1);
  return colon !== -1 && binding.length <= 256 && (root === 'val' || root === 'data') && isReportValuePath(path)
    ? { root, path }
    : null;
}

export const liveValueOptionsSchema = z.strictObject({
  format: z.string().regex(/^(?:currency:[A-Z]{3}|percent|number)(?::[0-6])?$/).optional(),
  sign: z.enum(['auto', 'always']).optional(),
  tone: z.enum(['sign', ...EDITORIAL_TONES]).optional(),
});

export type LiveValueOptions = z.infer<typeof liveValueOptionsSchema>;
