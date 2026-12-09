import { describe, expect, it } from 'vitest';
import { builtinSankeyViewSchema, sankeyEdgeKey } from './report-editorial.js';
import { computeSankeyConnectedSet, computeSankeyLayout, formatSankeyValue } from './report-sankey.js';

const nodes = ['a', 'b', 'c', 'd'].map(id => ({ id, label: id.toUpperCase() }));
const link = (source: string, target: string, value = 1) => ({ source, target, value });
const valid = { nodes, links: [link('a', 'b')] };

function expectClearLabels({ nodes }: ReturnType<typeof computeSankeyLayout>) {
  const boxes = nodes.map(node => ({
    x: node.labelX - (node.side === 'left' ? node.labelWidth : node.side === 'top' ? node.labelWidth / 2 : 0),
    y: node.labelY, width: node.labelWidth, height: 28,
  }));
  for (const [index, box] of boxes.entries()) {
    const overlaps = (other: typeof box) => box.x < other.x + other.width && other.x < box.x + box.width &&
      box.y < other.y + other.height && other.y < box.y + box.height;
    expect(boxes.slice(index + 1).some(overlaps), `Label overlap at ${nodes[index].id}`).toBe(false);
    expect(nodes.some(overlaps), `Bar overlap at ${nodes[index].id}`).toBe(false);
  }
}

describe('Sankey contract and layout', () => {
  it.each([
    { links: [link('a', 'b'), link('a', 'b')] },
    { links: [link('a', 'b'), link('b', 'c'), link('c', 'a')] },
    { links: [link('a', 'a')] },
    { links: [link('a', 'missing')] },
    { links: [link('a', 'b', 9e-13)] },
    { links: [link('a', 'b', 1.001e15)] },
    { links: [link('a', 'b', Infinity)] },
    { nodes: [nodes[0], nodes[0]] },
    { nodes: [nodes[0], { id: '\ud800', label: 'Broken' }] },
    { nodes: [nodes[0], { ...nodes[1], label: '\udc00' }] },
    { nodes: [nodes[0], { ...nodes[1], id: '__proto__' }] },
    { baseValue: 0 },
    { title: '\ud800' },
    { periods: [] },
  ])('rejects malformed data %#', change => {
    expect(builtinSankeyViewSchema.safeParse({ ...valid, ...change }).success).toBe(false);
  });

  it('accepts Unicode scalar text, UTF-16 IDs and both inclusive bounds', () => {
    const id = '😀'.repeat(32);
    const graph = { nodes: [nodes[0], { id, label: '😀'.repeat(120) }], links: [link('a', id, 1e-12)], baseValue: 1e15 };
    expect(builtinSankeyViewSchema.safeParse(graph).success).toBe(true);
    expect(builtinSankeyViewSchema.safeParse({ ...graph, baseValue: 1e-12, links: [link('a', id, 1e15)] }).success).toBe(true);
    expect(builtinSankeyViewSchema.safeParse({ ...graph, nodes: [nodes[0], { id: id + 'a', label: 'A' }] }).success).toBe(false);
  });

  it('untangles scrambled columns and leaves an air gap before each bar', () => {
    const graph = { nodes: [nodes[0], nodes[1], nodes[3], nodes[2]], links: [link('a', 'c', 2), link('b', 'd', 2)] };
    const { nodes: positioned, links, width, height, baseValue } = computeSankeyLayout(graph);
    const [a, b, c, d] = nodes.map(node => positioned.find(({ id }) => id === node.id)!);
    expect(Math.sign(a.y - b.y)).toBe(Math.sign(c.y - d.y));
    expect([a.side, c.side, a.x, c.x, a.width, width, height, baseValue]).toEqual(['left', 'right', 96, 459, 5, 560, 256, 2]);
    expect(links[0].path).toMatch(/^M102\.5,.*C.*457\.5,/u);
    expect(graph.links[0].source).toBe('a');
  });

  it('keeps tiny flows visible and leaves room for labels in dense columns', () => {
    const sources = Array.from({ length: 12 }, (_, index) => ({ id: String(index), label: String(index) }));
    const graph = { nodes: [...sources, ...nodes], links: [...sources.map(node => link(node.id, 'a', 1e-12)), link('a', 'b', 1e15)] };
    const layout = computeSankeyLayout(graph, 800);
    const internal = layout.nodes.find(node => node.id === 'a')!;
    expect(layout.width).toBe(800);
    expect(layout.height).toBe(740);
    expect([internal.side, internal.labelY, internal.labelWidth]).toEqual(['top', internal.y - 32, 104]);
    expect(layout.links[0].width).toBe(1);
    expect(layout.nodes.find(node => node.id === '0')?.height).toBe(2);
    const left = layout.nodes.filter(node => node.side === 'left');
    expect(left.every((node, index) => index === 0 || node.labelY - left[index - 1].labelY >= 34)).toBe(true);
  });

  it.each([
    [[link('a', 'b', 5), link('b', 'd', 5), link('a', 'c', 4), link('c', 'd', 4), link('a', 'd', 4)]],
    [[link('a', 'b', 5), link('b', 'c', 2), link('c', 'd', 25), link('a', 'd', 2)]],
  ])('routes a skipped ribbon clear of intermediate bars %#', links => {
    const layout = computeSankeyLayout({ nodes, links }, 640);
    expect(layout.nodes).toHaveLength(nodes.length);
    const ribbon = layout.links.find(({ key }) => key === sankeyEdgeKey('a', 'd'))!;
    const segments = ribbon.path.split(/[MCL]/u).slice(1).map(part => part.split(',').map(Number));
    for (const bar of layout.nodes.filter(({ id }) => id === 'b' || id === 'c')) {
      const index = segments.findIndex((segment, i) =>
        segment.length === 2 && segment[0] === bar.x + bar.width && segments[i - 1]?.at(-2) === bar.x);
      expect(index).toBeGreaterThan(0);
      const y = segments[index][1];
      expect(y).toBe(segments[index - 1].at(-1));
      expect(Math.max(bar.y - y, y - bar.y - bar.height)).toBeGreaterThanOrEqual(ribbon.width / 2);
    }
  });

  it('keeps each of 31 input labels closest to its own bar', () => {
    const inputs = Array.from({ length: 31 }, (_, i) => ({ id: String(i), label: String(i) }));
    const sink = { id: 'sink', label: 'Sink' };
    const links = inputs.map(({ id }, i) => link(id, sink.id, i === 0 ? 1e15 : 1));
    const layout = computeSankeyLayout({ nodes: [...inputs, sink], links });
    expectClearLabels(layout);
    const bars = layout.nodes.filter(node => node.side === 'left');
    for (const node of bars) {
      const distance = (bar: typeof node) => Math.abs(node.labelY + 14 - bar.y - bar.height / 2);
      expect(bars.every(other => other === node || distance(node) < distance(other))).toBe(true);
    }
  });

  it('places early sink labels without overlapping neighboring columns', () => {
    const graph = {
      nodes: [...nodes, { id: 'e', label: 'E' }],
      links: [link('a', 'b'), link('a', 'c', 4), link('c', 'd', 4), link('d', 'e', 5)],
    };
    const layout = computeSankeyLayout(graph);
    expect(layout.width).toBe(560);
    expect(layout.nodes.find(({ id }) => id === 'b')?.side).toBe('top');
    expectClearLabels(layout);
  });

  it.each([560, 640, 800])('keeps top labels clear of their bars at %i px', width => {
    const layout = computeSankeyLayout({
      nodes: [...nodes, { id: 'e', label: 'E' }],
      links: [link('a', 'b', 5), link('a', 'c', 2), link('a', 'd', 25), link('a', 'e', 100), link('d', 'e', 25)],
    }, width);
    expect(layout.nodes.find(({ id }) => id === 'd')?.side).toBe('top');
    expectClearLabels(layout);
  });

  it('fits the five-column income flow without collisions', () => {
    const ids = ['cloud', 'hardware', 'software', 'other', 'revenue', 'gross', 'cogs', 'operating', 'rd', 'sga', 'net', 'tax'];
    const links = [
      link('cloud', 'revenue', 35.6), link('hardware', 'revenue', 12.4), link('software', 'revenue', 8.2), link('other', 'revenue', 3.8),
      link('revenue', 'gross', 41.4), link('revenue', 'cogs', 18.6), link('gross', 'operating', 27.6),
      link('gross', 'rd', 8.4), link('gross', 'sga', 5.4), link('operating', 'net', 23.1), link('operating', 'tax', 4.5),
    ];
    const layout = computeSankeyLayout({ nodes: ids.map(id => ({ id, label: id })), links });
    expect(layout.width).toBe(637);
    expect(layout.nodes.filter(({ id }) => ['cogs', 'rd', 'sga'].includes(id)).map(({ side }) => side)).toEqual(['right', 'right', 'right']);
    expectClearLabels(layout);
  });

  it('traces ancestors and descendants without traversing sibling branches', () => {
    const selected = link('b', 'c');
    const links = [link('a', 'b'), selected, link('c', 'd'), link('b', 'e'), link('f', 'c'), link('a', 'g')];
    expect(computeSankeyConnectedSet(links, selected)).toEqual(new Set([
      sankeyEdgeKey('a', 'b'), sankeyEdgeKey('b', 'c'), sankeyEdgeKey('c', 'd'),
    ]));
    expect(sankeyEdgeKey('a:b', 'c')).not.toBe(sankeyEdgeKey('a', 'b:c'));
  });

  it.each([
    [35.6, '$B', '$35.6B'], [60, '€B', '€60B'], [35.6, 'M', '35.6 M'],
    [35.64, '%', '35.6%'], [1000, null, '1,000'],
    [0.04, '$B', '$0.04B'], [0.01, '$B', '$0.01B'], [0.03, '%', '0.03%'],
    [1e-12, '$B', '$1.0e-12B'], [1e-12, '%', '<0.001%'],
  ] as const)('formats %s with %s', (value, unit, output) => {
    expect(formatSankeyValue(value, unit)).toBe(output);
  });
});
