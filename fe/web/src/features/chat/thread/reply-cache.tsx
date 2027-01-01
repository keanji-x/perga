import { createContext, type ReactNode } from 'react';
import { parse, sanitizeAstPolicy } from '../../../../../core/markdown/public.ts';
import { useState } from '../../../ui/state/public.ts';

function parseReply(text: string) {
  const result = parse(text);
  return result.status === 'failed' ? null : sanitizeAstPolicy(result.value, { rawHtml: 'literal' });
}

export const ReplyParser = createContext(parseReply);

/** Cache pure syntax only. Links and images always bind to the current Track. */
export function ReplyCacheProvider({ children }: { children: ReactNode }) {
  const [read] = useState(() => {
    const entries = new Map<string, ReturnType<typeof parseReply>>();
    return (text: string) => {
      const cached = entries.get(text);
      const ast = cached === undefined ? parseReply(text) : cached;
      entries.delete(text);
      entries.set(text, ast);
      if (entries.size > 200) entries.delete(entries.keys().next().value!);
      return ast;
    };
  });
  return <ReplyParser.Provider value={read}>{children}</ReplyParser.Provider>;
}
