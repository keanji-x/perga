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

function bounded(text: string) {
  return text.length > MAX_CONTENT_LENGTH ? `${text.slice(0, MAX_CONTENT_LENGTH)}\n… (truncated)` : text;
}

/** Bound the complete disclosure as well as the pieces cached on separate pages. */
export function activityContent(...sections: (string | undefined)[]): { content?: string } {
  const text = sections.filter(Boolean).join('\n\n');
  return text.trim() ? { content: bounded(text) } : {};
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
