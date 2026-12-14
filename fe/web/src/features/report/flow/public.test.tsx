import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowNodeControlResult, FlowNodeProjection, FlowProjection } from '../../../../../core/domain/report-flow.ts';
import { balanceFlowRows, buildFlowLayout } from './layout.ts';
import { ReportFlowBlock } from './public.tsx';

afterEach(() => { cleanup(); });

function makeNode(overrides: Partial<FlowNodeProjection> & Pick<FlowNodeProjection, 'id' | 'title'>): FlowNodeProjection {
  return {
    source: 'agent',
    whenKind: 'immediate',
    after: [],
    doKind: 'run',
    canceled: false,
    repeat: false,
    status: 'pending',
    outcome: 'none',
    runCount: 0,
    firedCount: 0,
    waitingOn: [],
    gates: [],
    ...overrides,
  };
}

it('blocks duplicate watch controls while pending and reports the resulting effect or error', async () => {
  const node = makeNode({ id: 'watch', title: 'Watch', doKind: 'watch', status: 'waiting' });
  let resolve!: (result: FlowNodeControlResult) => void;
  const promise = new Promise<FlowNodeControlResult>(settle => { resolve = settle; });
  const control = vi.fn<(id: string) => Promise<FlowNodeControlResult>>()
    .mockReturnValueOnce(promise)
    .mockRejectedValueOnce(new Error('Downstream tasks are still active.'));
  const flow = { rev: 1, nodes: [node], archived: [] };
  const view = render(<ReportFlowBlock flow={flow} onControlFlowNode={control} />);
  const probe = screen.getByRole('button', { name: 'Probe now' });
  fireEvent.click(probe);
  expect(probe.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(probe);
  expect(control).toHaveBeenCalledExactlyOnceWith('watch');
  resolve({ nodeId: 'watch', action: 'probe', effect: 'queued_reprobe', node });
  expect((await screen.findByText('Re-probe queued.')).getAttribute('role')).toBe('status');

  const cooldown: FlowNodeProjection = { ...node, status: 'done', repeat: true, outcome: 'ok' };
  view.rerender(<ReportFlowBlock flow={{ ...flow, nodes: [cooldown] }} onControlFlowNode={control} />);
  fireEvent.click(screen.getByRole('button', { name: 'Probe now' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Downstream tasks are still active.');
});

describe('buildFlowLayout', () => {
  it('layers branching DAG topologically and handles cycles defensively', () => {
    const nodes: FlowNodeProjection[] = [
      makeNode({ id: 'fix-r2', title: '修复 R1', status: 'done', outcome: 'ok' }),
      makeNode({ id: 'wait-ci', title: '等待 CI', whenKind: 'after', after: [{ node: 'fix-r2', on: 'ok' }], doKind: 'watch', status: 'waiting' }),
      makeNode({ id: 'recheck-a', title: '复审 A', whenKind: 'after', after: [{ node: 'wait-ci', on: 'ok' }] }),
      makeNode({ id: 'fix-ci', title: 'CI 红灯修复', whenKind: 'after', after: [{ node: 'wait-ci', on: 'attention' }] }),
      makeNode({ id: 'standalone-cron', title: '每日静默巡检', whenKind: 'cron', cron: '0 9 * * *' }),
    ];

    const layout = buildFlowLayout(nodes);
    expect(layout.hasCycle).toBe(false);
    expect(layout.layers).toHaveLength(3);
    expect(layout.layers[0].nodes.map((n) => n.node.id)).toEqual(['fix-r2']);
    expect(layout.layers[1].nodes.map((n) => n.node.id)).toEqual(['wait-ci']);
    expect(layout.layers[2].nodes.map((n) => n.node.id)).toEqual(['recheck-a', 'fix-ci']);
    expect(layout.cronNodes.map((n) => n.id)).toEqual(['standalone-cron']);

    const cyclic = buildFlowLayout([
      makeNode({ id: 'a', title: 'A', whenKind: 'after', after: [{ node: 'b', on: 'ok' }] }),
      makeNode({ id: 'b', title: 'B', whenKind: 'after', after: [{ node: 'a', on: 'ok' }] }),
    ]);
    expect(cyclic.hasCycle).toBe(true);
    expect(cyclic.layers).toHaveLength(1);
    expect(cyclic.layers[0].isCycleFallback).toBe(true);
    expect(cyclic.layers[0].nodes.map((n) => n.node.id)).toEqual(['a', 'b']);

    // Root feeding both sides of a cycle must still flag hasCycle and place cycle nodes in fallback.
    const rootedCycle = buildFlowLayout([
      makeNode({ id: 'root', title: 'Root' }),
      makeNode({ id: 'x', title: 'X', whenKind: 'after', after: [{ node: 'root', on: 'ok' }, { node: 'y', on: 'ok' }] }),
      makeNode({ id: 'y', title: 'Y', whenKind: 'after', after: [{ node: 'root', on: 'ok' }, { node: 'x', on: 'ok' }] }),
    ]);
    expect(rootedCycle.hasCycle).toBe(true);
    expect(rootedCycle.layers).toHaveLength(2);
    expect(rootedCycle.layers[0].nodes.map((n) => n.node.id)).toEqual(['root']);
    expect(rootedCycle.layers[1].isCycleFallback).toBe(true);
    expect(rootedCycle.layers[1].nodes.map((n) => n.node.id)).toEqual(['x', 'y']);
  });

  it('balances periodic rows without lonely single-item orphans', () => {
    const rowLengths = (count: number) =>
      balanceFlowRows(Array.from({ length: count }, (_, idx) => idx), 3).map((row) => row.length);

    expect(rowLengths(0)).toEqual([]);
    expect(rowLengths(1)).toEqual([1]);
    expect(rowLengths(2)).toEqual([2]);
    expect(rowLengths(3)).toEqual([3]);
    expect(rowLengths(4)).toEqual([2, 2]);
    expect(rowLengths(5)).toEqual([3, 2]);
    expect(rowLengths(6)).toEqual([3, 3]);
    expect(rowLengths(7)).toEqual([3, 2, 2]);
    expect(rowLengths(8)).toEqual([3, 3, 2]);
  });
});

describe('ReportFlowBlock (builtin:flow)', () => {
  it('distinguishes active steps, gate verification and waiting watches', () => {
    const { container } = render(<ReportFlowBlock flow={{ rev: 1, archived: [], nodes: [
      makeNode({ id: 'run', title: 'Run', status: 'running' }),
      makeNode({ id: 'gate', title: 'Verify', status: 'verifying' }),
      makeNode({ id: 'ci', title: 'CI', doKind: 'watch', status: 'waiting' }),
    ] }} />);
    expect(container.querySelectorAll('[data-nc-working-kind="flow"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-nc-working-kind="watch"]')).toHaveLength(1);
    expect(screen.getAllByText('Flow running')).toHaveLength(2);
    expect(screen.getByText('Watching')).toBeTruthy();
  });

  it('shows archive-only Flow as a compact disclosure with an accessible region name', () => {
    const flow: FlowProjection = {
      rev: 1,
      nodes: [],
      archived: [{ id: 'review', title: 'Review', doKind: 'run', status: 'done', outcome: 'ok',
        runCount: 1, archivedAtMs: 1_760_000_000_000 }],
    };
    const { rerender } = render(<ReportFlowBlock flow={flow} />);
    const region = within(screen.getByRole('region', { name: 'Flow' }));
    expect(region.queryByRole('heading')).toBeNull();
    expect(region.queryByRole('navigation', { name: 'Flow graph' })).toBeNull();

    const toggle = region.getByRole('button', { name: 'Archived (1)' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(region.queryByRole('table')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(within(region.getByRole('table', { name: 'Archived flow steps' })).getByText('Review')).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(region.queryByRole('table')).toBeNull();

    rerender(<ReportFlowBlock flow={flow} title="Run history" />);
    expect(screen.getByRole('region', { name: 'Run history' })).toBeTruthy();
  });

  it('opens the child Track from active and archived steps once it has an ID', () => {
    const onOpenTrack = vi.fn();
    render(<ReportFlowBlock onOpenTrack={onOpenTrack} flow={{
      rev: 2,
      nodes: [
        makeNode({ id: 'cache', title: 'Cache', doKind: 'track', status: 'done', outcome: 'ok', childTrackId: 'trk_cache' }),
        makeNode({ id: 'later', title: 'Later', doKind: 'track' }),
      ],
      archived: [{ id: 'storage', title: 'Storage', doKind: 'track', status: 'done', outcome: 'ok',
        runCount: 1, childTrackId: 'trk_storage', archivedAtMs: 1_760_000_000_000 }],
    }} />);

    const scheduled = within(screen.getByRole('article', { name: 'Later' }));
    expect(scheduled.getByText('Spawn track')).toBeTruthy();
    expect(scheduled.queryByRole('button', { name: 'Open child track' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Cache/ }));
    fireEvent.click(within(screen.getByRole('article', { name: 'Cache' })).getByRole('button', { name: 'Open child track' }));
    fireEvent.click(screen.getByRole('button', { name: /Archived \(1\)/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Open child track from Storage' }));
    expect(onOpenTrack.mock.calls).toEqual([['trk_cache'], ['trk_storage']]);
  });

  it('renders layered branches, watch progress, attention auto-selection, worker jump, balanced periodic cards, and archived drawer without action buttons', () => {
    const onOpenWorker = vi.fn();

    const flow: FlowProjection = {
      rev: 5,
      filePath: '/data/tracks/trk_1/flow.json',
      nodes: [
        makeNode({
          id: 'fix-r2',
          title: '修复 R1 拦截项并推送',
          status: 'done',
          outcome: 'ok',
          outcomeSummary: '已修复边界条件并推送提交 `a1b2c3d`。',
          runCount: 1,
          model: 'claude-opus-4-6',
          sessionId: 'ses_impl_1',
          finishedAtMs: 1_760_000_000_000,
          gates: [
            { label: 'dotnet test', status: 'pass', command: 'dotnet test Perga.sln', output: 'All 42 tests passed.' },
          ],
        }),
        makeNode({
          id: 'wait-ci',
          title: '等待 PR #115 CI',
          whenKind: 'after',
          after: [{ node: 'fix-r2', on: 'ok' }],
          doKind: 'watch',
          status: 'waiting',
          watchProgress: {
            probeKind: 'prChecks',
            label: 'PR #115',
            passedChecks: 3,
            totalChecks: 5,
            lastCheckedAtMs: 1_760_000_060_000,
            timeoutAtMs: 1_760_001_800_000,
            detail: '2 checks still queued on ubuntu-latest',
          },
        }),
        makeNode({
          id: 'recheck-a',
          title: '复审 A（复用原上下文）',
          whenKind: 'after',
          after: [{ node: 'wait-ci', on: 'ok' }],
          targetSession: 'ses_reviewer_a',
          role: 'review',
          model: 'gpt-5.3-codex',
          status: 'pending',
          waitingOn: ['wait-ci'],
          prompt: '基于原上下文复审最新 diff。',
        }),
        makeNode({
          id: 'fix-ci',
          title: 'CI 红灯自动修复',
          whenKind: 'after',
          after: [{ node: 'wait-ci', on: 'attention' }],
          role: 'impl',
          status: 'done',
          outcome: 'attention',
          outcomeSummary: 'Unit test `FlowReconcilerTests` failed on Linux runner.',
          model: 'claude-sonnet-4-6',
          sessionId: 'ses_ci_fixer',
        }),
        makeNode({
          id: 'daily-ci-metrics',
          title: '每日 CI 指标采集',
          source: 'template',
          whenKind: 'cron',
          cron: '0 9 * * *',
          tz: 'Asia/Shanghai',
          cmd: './scripts/collect-ci.sh',
          runCount: 12,
          firedCount: 12,
          nextFireAtMs: 1_760_086_400_000,
        }),
      ],
      archived: [
        {
          id: 'design-r1',
          title: '架构初审',
          doKind: 'run',
          status: 'done',
          outcome: 'ok',
          outcomeSummary: 'L2 方案已定稿。',
          runCount: 1,
          sessionId: 'ses_arch_1',
          model: 'claude-opus-4-6',
          finishedAtMs: 1_759_900_000_000,
          archivedAtMs: 1_759_950_000_000,
        },
      ],
    };

    const { container } = render(
      <ReportFlowBlock
        flow={flow}
        onOpenWorker={onOpenWorker}
        renderText={(text) => <span>{text}</span>}
        renderMarkdown={(md) => <div data-testid="flow-md">{md}</div>}
      />,
    );

    const region = within(screen.getByRole('region', { name: 'Flow' }));
    expect(region.getByRole('heading', { name: 'Flow' })).toBeTruthy();
    expect(region.getByRole('navigation', { name: 'Flow graph' })).toBeTruthy();

    // 1. Topological layers: fix-r2 (0) -> wait-ci (1) -> [recheck-a, fix-ci] (2)
    expect(container.querySelectorAll('[data-nc-flow-layer]')).toHaveLength(3);
    expect(screen.getByText('PR #115 · 3/5 checks · Waiting')).toBeTruthy();

    // 2. Attention node auto-selected by default with summary highlight (strictly read-only: no cancel button)
    const panel = screen.getByRole('article', { name: 'CI 红灯自动修复' });
    expect(within(panel).getByRole('alert').textContent).toContain('Unit test `FlowReconcilerTests` failed on Linux runner.');
    expect(within(panel).queryByRole('button', { name: '取消节点' })).toBeNull();

    // Clicking model in detail byline opens worker session
    fireEvent.click(within(panel).getByRole('button', { name: 'claude-sonnet-4-6' }));
    expect(onOpenWorker).toHaveBeenCalledWith('ses_ci_fixer');

    // 3. Clicking wait-ci shows watch progress details without any report mutation button
    fireEvent.click(screen.getByRole('button', { name: /^Watching 等待 PR #115 CI/ }));
    const watchPanel = screen.getByRole('article', { name: '等待 PR #115 CI' });
    expect(within(watchPanel).getByRole('region', { name: 'Watch probe progress' }).textContent).toContain('2 checks still queued');
    expect(within(watchPanel).queryByRole('button', { name: '取消节点' })).toBeNull();

    // 4. Clicking recheck-a shows `Reuses context` hint and clicking model jumps to targetSession
    fireEvent.click(screen.getByRole('button', { name: /^复审 A（复用原上下文）/ }));
    const recheckPanel = screen.getByRole('article', { name: '复审 A（复用原上下文）' });
    expect(recheckPanel.textContent).toContain('Reuses context');
    fireEvent.click(within(recheckPanel).getByRole('button', { name: 'gpt-5.3-codex' }));
    expect(onOpenWorker).toHaveBeenCalledWith('ses_reviewer_a');

    // 5. Clicking fix-r2 reveals Gate citation strip
    fireEvent.click(screen.getByRole('button', { name: /^修复 R1 拦截项并推送/ }));
    const fixPanel = screen.getByRole('article', { name: '修复 R1 拦截项并推送' });
    fireEvent.click(within(fixPanel).getByRole('button', { name: /dotnet test/ }));
    expect(within(fixPanel).getByRole('region', { name: 'dotnet test output' }).textContent).toContain('All 42 tests passed.');

    // 6. Periodic cron cards show schedule & actual run count
    const cronFooter = screen.getByRole('region', { name: 'Periodic schedules' });
    expect(cronFooter.textContent).toContain('每日 CI 指标采集');
    expect(cronFooter.textContent).toContain('0 9 * * *');
    expect(cronFooter.textContent).toContain('12 runs');

    // 7. Collapsible archived history drawer expands on click and links worker session
    const archiveToggle = screen.getByRole('button', { name: /Archived \(1\)/ });
    expect(archiveToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('table', { name: 'Archived flow steps' })).toBeNull();

    fireEvent.click(archiveToggle);
    expect(archiveToggle.getAttribute('aria-expanded')).toBe('true');
    const archiveTable = screen.getByRole('table', { name: 'Archived flow steps' });
    expect(archiveTable.textContent).toContain('架构初审');
    fireEvent.click(within(archiveTable).getByRole('button', { name: 'claude-opus-4-6' }));
    expect(onOpenWorker).toHaveBeenCalledWith('ses_arch_1');
  });

  it('does not show waiting label on a settled watch node detail', () => {
    const flow: FlowProjection = {
      rev: 2,
      nodes: [
        makeNode({
          id: 'watch-done',
          title: '等待 PR #122 CI',
          doKind: 'watch',
          status: 'done',
          outcome: 'ok',
          outcomeSummary: 'PR #122 all 3 checks passed.',
          watchProgress: {
            probeKind: 'prChecks',
            label: 'PR #122',
            passedChecks: 3,
            totalChecks: 3,
            detail: 'PR #122 all 3 checks passed.',
          },
        }),
      ],
      archived: [],
    };
    render(<ReportFlowBlock flow={flow} />);
    const panel = screen.getByRole('article', { name: '等待 PR #122 CI' });
    const watchRegion = within(panel).getByRole('region', { name: 'Watch probe progress' });
    expect(watchRegion.textContent).toContain('PR #122 · 3/3 checks');
    expect(watchRegion.textContent).not.toContain('Waiting');
  });

  it('shows evergreen watch progress without a timeout deadline', () => {
    render(<ReportFlowBlock flow={{
      rev: 1,
      archived: [],
      nodes: [makeNode({
        id: 'poll',
        title: '探针',
        doKind: 'watch',
        repeat: true,
        status: 'waiting',
        watchProgress: {
          probeKind: 'cmd',
          label: '探针',
          lastCheckedAtMs: 1_760_000_000_000,
          timeoutAtMs: null,
        },
      })],
    }} />);
    const progress = screen.getByRole('region', { name: 'Watch probe progress' });
    expect(within(progress).getByText('Evergreen watch')).toBeTruthy();
    expect(within(progress).getByText(/^Last checked/)).toBeTruthy();
    expect(within(progress).queryByText(/^Timeout/)).toBeNull();
  });

  it('shows continuing state instead of terminal done between waves of a repeating watch', () => {
    render(<ReportFlowBlock flow={{
      rev: 2,
      archived: [],
      nodes: [makeNode({
        id: 'poll',
        title: '常青探针',
        doKind: 'watch',
        repeat: true,
        status: 'done',
        outcome: 'ok',
        runCount: 1,
        watchProgress: {
          probeKind: 'cmd',
          label: '常青探针',
          lastCheckedAtMs: 1_760_000_000_000,
          timeoutAtMs: null,
        },
      })],
    }} />);
    const panel = screen.getByRole('article', { name: '常青探针' });
    expect(within(panel).getByText('Next cycle')).toBeTruthy();
    expect(within(panel).queryByText('Completed')).toBeNull();
  });
});
