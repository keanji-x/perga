/** Readable provider content stays in the domain; the browser renders it as plain code text. */
const MAX_CONTENT_LENGTH = 32_768;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function textBlocks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((part: unknown) => {
    if (typeof part === 'string') return part.trim() ? [part] : [];
    const block = record(part);
    return typeof block?.text === 'string' && block.text.trim() ? [block.text] : [];
  });
}

function printable(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function bounded(text: string, limit = MAX_CONTENT_LENGTH) {
  const suffix = '\n… (truncated)';
  // Join the clipped pieces so V8 can release the full response behind the slice.
  return text.length > limit ? [text.slice(0, limit - suffix.length), suffix].join('') : text;
}

/** Give both sections room. A short section leaves its unused space to the other. */
export function activityContent(first: string, second = ''): { content?: string } {
  if (!first || !second) {
    const text = first || second;
    return text.trim() ? { content: bounded(text) } : {};
  }
  const available = MAX_CONTENT_LENGTH - 2;
  const firstLimit = Math.min(first.length, Math.max(available / 2, available - second.length));
  return { content: bounded(first, firstLimit) + '\n\n' + bounded(second, available - firstLimit) };
}

export function toolInput(args: unknown): string {
  const argsObj = record(args);
  const hasArgs = argsObj !== null ? Object.keys(argsObj).length > 0 : args !== null && args !== undefined && args !== '';
  const input = hasArgs ? printable(args) : null;
  return input ? bounded(`Input\n${input}`) : '';
}

export function toolOutput(output: unknown, isError: boolean): string {
  const result = record(output);
  const body = isError || result === null ? printable(output) : [
    ...textBlocks(result.content), printable(result.structuredContent ?? (Object.hasOwn(result, 'content') ? undefined : result)),
  ].filter(Boolean).join('\n\n');
  return body ? bounded(`${isError ? 'Error' : 'Output'}\n${body}`) : '';
}
