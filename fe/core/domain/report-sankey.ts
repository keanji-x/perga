import { sankey, sankeyLeft, sankeyLinkHorizontal, type SankeyLink, type SankeyNode } from 'd3-sankey';
import { sankeyDepths, sankeyEdgeKey, type BuiltinSankeyView } from './report-editorial.js';

export const SANKEY_MIN_WIDTH = 560;
const nodeWidth = 5;
const edgeMargin = 96;
const topMargin = 50;
const bottomMargin = 18;
const airGap = 1.5;
const sideLabelWidth = 89;
const topLabelWidth = 104;
const labelGap = 7;
const labelHeight = 28;
const labelPitch = 34;
const columnStep = 110;

type NodeData = BuiltinSankeyView['nodes'][number] & { key: string; relay: boolean };
type LinkData = { value: number };
type FlowNode = SankeyNode<NodeData, LinkData>;

/** Lay out a validated view without mutating its nodes or links. */
export function computeSankeyLayout(view: BuiltinSankeyView, availableWidth = SANKEY_MIN_WIDTH) {
  const counts: number[] = [];
  const depths = sankeyDepths(view);
  for (const depth of depths.values()) counts[depth] = (counts[depth] ?? 0) + 1;
  // Reserve ribbon space in each skipped column before D3 positions the bars.
  const expandedNodes: NodeData[] = view.nodes.map(node => ({ ...node, key: `node:${node.id}`, relay: false }));
  const chains = view.links.map(({ source, target, value }, index) => {
    const keys = [`node:${source}`];
    for (let depth = depths.get(source)! + 1; depth < depths.get(target)!; depth++) {
      const key = `__relay:${index}:${depth}`;
      expandedNodes.push({ key, id: key, label: '', relay: true });
      counts[depth]++;
      keys.push(key);
    }
    keys.push(`node:${target}`);
    return keys.slice(1).map<SankeyLink<NodeData, LinkData>>((end, hop) => ({ source: keys[hop], target: end, value }));
  });
  const height = Math.max(256, topMargin + bottomMargin + Math.max(...counts) * 48);
  const width = Math.max(availableWidth, SANKEY_MIN_WIDTH, 2 * edgeMargin + nodeWidth + (counts.length - 1) * columnStep);
  const graph = sankey<NodeData, LinkData>()
    .nodeId(node => node.key).nodeAlign(sankeyLeft).nodeWidth(nodeWidth).nodePadding(labelPitch)
    .extent([[edgeMargin, topMargin], [width - edgeMargin, height - bottomMargin]])
    .iterations(32)({ nodes: expandedNodes, links: chains.flat() });
  const path = sankeyLinkHorizontal<NodeData, LinkData>()
    .source(link => {
      const node = link.source as FlowNode;
      return [node.x1! + (node.relay ? 0 : airGap), link.y0!];
    })
    .target(link => {
      const node = link.target as FlowNode;
      return [node.x0! - (node.relay ? 0 : airGap), link.y1!];
    });

  const columns = counts.map(() => [] as FlowNode[]);
  for (const node of graph.nodes) if (!node.relay) columns[node.depth!].push(node);
  // A sink label can reach into the next column, so place that column first.
  let nextTopLabels: { labelX: number; labelY: number }[] = [];
  const nodes = columns.toReversed().map((column, offset) => {
    // Reserve room above each label before placing the one above it.
    let capY = height - labelHeight;
    const labels = column.sort((a, b) => b.y0! - a.y0!).map((node, index) => {
      const { id, label, tone, emphasis, delta, display, note, value, x0, x1, y0, y1, sourceLinks, targetLinks } = node;
      const barHeight = Math.max(2, y1! - y0!);
      const sideY = Math.min(y0! + (barHeight - labelHeight) / 2, capY);
      const rightX = x1! + labelGap;
      const earlySink = sourceLinks!.length === 0 && offset > 0 && offset < columns.length - 1;
      const blocked = earlySink && (index === column.length - 1 || nextTopLabels.some(label =>
        rightX + sideLabelWidth > label.labelX - topLabelWidth / 2 && Math.abs(sideY - label.labelY) < labelHeight));
      const internal = targetLinks!.length > 0 && sourceLinks!.length > 0;
      const side = targetLinks!.length === 0 ? 'left' : internal || blocked ? 'top' : 'right';
      const labelY = side === 'top' ? Math.min(y0! - 32, capY) : sideY;
      capY = labelY - labelPitch;
      const labelX = side === 'left' ? x0! - labelGap : side === 'right' ? rightX : (x0! + x1!) / 2;
      return {
        id, label, tone, emphasis, delta, display, note, internal, side, labelX, labelY,
        labelWidth: side === 'top' ? topLabelWidth : sideLabelWidth,
        x: x0!, y: y0!, width: nodeWidth, height: barHeight, amount: value!,
      };
    }).reverse();
    nextTopLabels = labels.filter(label => label.side === 'top');
    return labels;
  }).reverse().flat();
  const links = view.links.map(({ source, target, value, tone, note }, index) => {
    const hops = chains[index];
    const from = hops[0].source as FlowNode;
    const to = hops.at(-1)!.target as FlowNode;
    return {
      source, target, value, note, key: sankeyEdgeKey(source, target),
      path: hops.map((hop, i) => i === 0 ? path(hop)! : `L${path(hop)!.slice(1)}`).join(''),
      width: Math.max(1, hops[0].width!),
      tone: tone ?? (to.tone === 'accent' ? from.tone : to.tone ?? from.tone),
      emphasis: from.emphasis && to.emphasis,
    };
  });
  return { nodes, links, width, height, baseValue: view.baseValue ?? Math.max(...nodes.map(node => node.amount)) };
}

/** Trace upstream from the source and downstream from the target independently. */
export function computeSankeyConnectedSet(
  links: BuiltinSankeyView['links'], selected: Pick<BuiltinSankeyView['links'][number], 'source' | 'target'>,
): Set<string> {
  const connected = new Set([sankeyEdgeKey(selected.source, selected.target)]);
  for (const direction of ['source', 'target'] as const) {
    const opposite = direction === 'source' ? 'target' : 'source';
    const visited = new Set([selected[direction]]);
    for (const id of visited) {
      for (const link of links) {
        if (link[opposite] !== id) continue;
        visited.add(link[direction]);
        connected.add(sankeyEdgeKey(link.source, link.target));
      }
    }
  }
  return connected;
}

export function formatSankeyValue(value: number, unit?: string | null): string {
  if (unit === '%' && value > 0 && value < 0.001) return '<0.001%';
  const amount = value >= 0.05 || value <= 0
    ? new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(value)
    : value >= 0.001 ? new Intl.NumberFormat('en', { maximumSignificantDigits: 2 }).format(value)
    : value.toExponential(1);
  if (!unit) return amount;
  if (/^[$€£¥]/u.test(unit)) return `${unit[0]}${amount}${unit.slice(1)}`;
  return unit === '%' ? `${amount}%` : `${amount} ${unit}`;
}
