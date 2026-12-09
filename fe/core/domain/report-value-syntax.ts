import { z } from 'zod';
import { EDITORIAL_TONES } from './report-editorial.js';

export type ReportValuePath = Readonly<{ root: 'val' | 'data' | 'ref'; path: string }>;

export function isSafeReportValueKey(key: string): boolean {
  return key !== '__proto__' && key !== 'prototype' && key !== 'constructor';
}

const MAX_PATH_LENGTH = 256;
const MAX_SEGMENT_LENGTH = 64;
const MAX_PATH_SEGMENTS = 16;

function isSafeReportValueSegment(key: string, maxLength = MAX_SEGMENT_LENGTH): boolean {
  return key.length > 0 && key.length <= maxLength && !/[^A-Za-z0-9._:@+-]/.test(key)
    && key !== '.' && key !== '..' && isSafeReportValueKey(key);
}

export function parseReportValuePath(path: string, writable = false): string[] | null {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return null;
  const keys = path.split('/');
  return keys.length <= MAX_PATH_SEGMENTS &&
    keys.every(key => isSafeReportValueSegment(key) && (!writable || key !== '_meta'))
    ? keys : null;
}

export function isReportValuePath(path: string): boolean {
  return parseReportValuePath(path) !== null;
}

export function parseReportValueBinding(binding: string): ReportValuePath | null {
  const colon = binding.indexOf(':');
  if (colon === -1) return null;
  const root = binding.slice(0, colon);
  const path = binding.slice(colon + 1);
  return (root === 'val' || root === 'data' || root === 'ref') &&
    (isReportValuePath(path) || (root === 'val' && isSafeReportValueSegment(path, MAX_PATH_LENGTH - 'val:'.length)))
    ? { root, path }
    : null;
}

export const liveValueOptionsSchema = z.strictObject({
  format: z.string().regex(/^(?:currency:[A-Z]{3}|percent|number)(?::[0-6])?$/).optional(),
  sign: z.enum(['auto', 'always']).optional(),
  tone: z.enum(['sign', ...EDITORIAL_TONES]).optional(),
});

export type LiveValueOptions = z.infer<typeof liveValueOptionsSchema>;
