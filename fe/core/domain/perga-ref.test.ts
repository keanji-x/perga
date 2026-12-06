import { describe, expect, it } from 'vitest';
import {
  compactRefQuote,
  describePergaRef,
  formatPergaRefDestination,
  parseMessageWithRefs,
  parsePergaRef,
  pergaRefKey,
  serializeMessageWithRefs,
  type PergaRef,
} from './perga-ref.js';
import { isWellFormed } from './report-editorial.js';

describe('perga-ref', () => {
  it('parses report, conversation, file, source, and entity destinations through one unified entry point', () => {
    expect(parsePergaRef('perga://report/b_25ab')).toEqual({ kind: 'report', blockId: 'b_25ab' });
    expect(parsePergaRef('perga://report/flow:review')).toEqual({ kind: 'report', blockId: 'flow:review' });
    expect(parsePergaRef('perga://report/flow:deploy:check')).toEqual({ kind: 'report', blockId: 'flow:deploy:check' });
    expect(parsePergaRef('perga://track/trk_123#flow:review')).toEqual({ kind: 'report', trackId: 'trk_123', blockId: 'flow:review' });
    expect(parsePergaRef('perga://report/flow:../review')).toBeNull();
    expect(parsePergaRef('perga://track/trk_123#b_25ab')).toEqual({
      kind: 'report',
      trackId: 'trk_123',
      blockId: 'b_25ab',
    });
    expect(parsePergaRef('prototypes/equity/model.py#L12-L18')).toEqual({
      kind: 'file',
      path: 'prototypes/equity/model.py',
      line: 12,
      endLine: 18,
    });
    expect(parsePergaRef('perga://source/src_1a2b3c4d#q2')).toEqual({
      kind: 'source',
      sourceId: 'src_1a2b3c4d',
      quoteId: 'q2',
      destination: 'perga://source/src_1a2b3c4d#q2',
    });
    expect(parsePergaRef('perga://entity/lean/Main.thm_1')).toEqual({
      kind: 'entity',
      id: 'lean/Main.thm_1',
    });
    expect(parsePergaRef('perga://session/ses_123')).toEqual({ kind: 'session', sessionId: 'ses_123' });
    expect(parsePergaRef('perga://session/ses_123#message')).toBeNull();
    expect(parsePergaRef('https://example.com/docs')).toBeNull();
  });

  it('round-trips multiple mixed refs with quotes and comment body cleanly', () => {
    const refs: readonly PergaRef[] = [
      {
        kind: 'report',
        trackId: 'trk_abc',
        blockId: 'b_25ab',
        heading: '核心判断',
        quote: '真相源被锁死在一份手动 "data_patch" 里',
      },
      {
        kind: 'file',
        path: 'src/model/dcf model.py',
        line: 42,
        endLine: 48,
        quote: 'fcf_margin = fcf / revenue',
      },
      {
        kind: 'entity',
        id: 'nvda.gross_margin',
        label: 'FY27E 毛利率',
      },
      { kind: 'session', sessionId: 'ses_123', label: 'Review notes', quote: 'The tests passed.' },
    ];

    const serialized = serializeMessageWithRefs(refs, '毛利率改成 67% 再重算一遍');
    expect(serialized).toContain('perga://track/trk_abc#b_25ab');
    expect(serialized).toContain('> [Review notes](perga://session/ses_123) "The tests passed."');
    expect(serialized).toContain('src/model/dcf%20model.py#L42-L48');
    expect(serialized).toContain('毛利率改成 67% 再重算一遍');

    const parsed = parseMessageWithRefs(serialized);
    expect(parsed.body).toBe('毛利率改成 67% 再重算一遍');
    expect(parsed.refs).toEqual(refs);
    expect(describePergaRef(parsed.refs[3])).toMatchObject({
      tone: 'session', label: 'Review notes', meta: 'Conversation', quote: 'The tests passed.',
    });
  });

  it('leaves ordinary user messages and regular blockquotes completely untouched', () => {
    const plain = '普通消息，没有任何引用';
    expect(parseMessageWithRefs(plain)).toEqual({ refs: [], body: plain });

    const normalQuote = '> 这只是普通引用，不是 PergaRef\n\n继续说';
    expect(parseMessageWithRefs(normalQuote)).toEqual({ refs: [], body: normalQuote });

    const webQuote = '> [OpenAI](https://openai.com) "quote"\n\n正文';
    expect(parseMessageWithRefs(webQuote)).toEqual({ refs: [], body: webQuote });

    const bareWordLinkQuote = '> [see docs](notes)\n\n继续讨论';
    expect(parseMessageWithRefs(bareWordLinkQuote)).toEqual({ refs: [], body: bareWordLinkQuote });
  });

  it('round-trips paths and ids containing parentheses, spaces, brackets, and escaped quotes', () => {
    const refs: readonly PergaRef[] = [
      {
        kind: 'file',
        path: 'app/(tabs)/report (v2).tsx',
        line: 10,
        endLine: 14,
        quote: 'const x = "a\\b";',
      },
      {
        kind: 'entity',
        id: 'lean/thm(1)',
        label: 'Theorem [1]',
      },
    ];
    const serialized = serializeMessageWithRefs(refs, 'Check edge chars');
    expect(serialized).toContain('app/%28tabs%29/report%20%28v2%29.tsx#L10-L14');
    expect(serialized).toContain('perga://entity/lean%2Fthm%281%29');

    const parsed = parseMessageWithRefs(serialized);
    expect(parsed.body).toBe('Check edge chars');
    expect(parsed.refs).toEqual([
      refs[0],
      { kind: 'entity', id: 'lean/thm(1)', label: 'Theorem 1' },
    ]);
  });

  it('supports ref-only messages with empty body and produces stable deduplication keys', () => {
    const ref: PergaRef = { kind: 'report', blockId: 'b_1', quote: '  multi\n   space   text  ' };
    const serialized = serializeMessageWithRefs([ref], '');
    const parsed = parseMessageWithRefs(serialized);
    expect(parsed.body).toBe('');
    expect(parsed.refs).toEqual([{ kind: 'report', blockId: 'b_1', quote: 'multi space text' }]);

    expect(pergaRefKey(ref)).toBe(pergaRefKey({ kind: 'report', blockId: 'b_1', quote: 'multi space text' }));
    expect(compactRefQuote('a'.repeat(20), 10)).toBe('aaaaaaaaa…');
    expect(formatPergaRefDestination({ kind: 'file', path: 'a/b.ts', line: 5, endLine: 5 })).toBe('a/b.ts#L5');
    expect(describePergaRef({ kind: 'file', path: 'a/b.ts', line: 5, endLine: 9 })).toMatchObject({
      tone: 'file',
      label: 'b.ts',
      meta: 'L5–9',
    });
  });

  it('distinguishes identical excerpts under different report headings', () => {
    const ref = { kind: 'report', blockId: 'topics', quote: 'Use the review checklist.' } as const;
    const first = pergaRefKey({ ...ref, heading: 'Review cadence 0 · area/review-0' });
    expect(first).toBe(pergaRefKey({ ...ref, heading: ' Review cadence 0  ·\narea/review-0 ' }));
    expect(first).not.toBe(pergaRefKey({ ...ref, heading: 'Review cadence 1 · area/review-1' }));
    expect(pergaRefKey(ref)).toBe('report:perga://report/topics:Use the review checklist.');
    expect(pergaRefKey({ ...ref, heading: ' \n ' })).toBe(pergaRefKey(ref));
  });

  it('truncates quotes by Unicode code point', () => {
    const quote = compactRefQuote('ab😀extra', 4);
    expect(isWellFormed(quote)).toBe(true);
    expect(quote).toBe('ab😀…');
    expect(compactRefQuote('abc😀', 4)).toBe('abc😀');
  });
});
