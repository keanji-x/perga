using Perga.Contracts;
using Perga.Kernel.Flow;

namespace Perga.Kernel.Actors;

public sealed partial class TrackActor
{
    private long? _watchRearmAtMs;
    private CancellationTokenSource? _watchRearmTimer;

    private async Task<bool> RearmConvergedWatchesCoreAsync(
        FlowSpecDto liveSpec, Dictionary<string, TaskDto> tasks, long now, CancellationToken ct, TaskDto? probe = null)
    {
        var watches = liveSpec.Nodes.Where(node => !node.Canceled && FlowConstants.IsRepeatingWatch(node)).ToArray();
        if (watches.Length == 0)
        {
            ScheduleWatchRearmCore(null);
            return false;
        }

        var downstream = TrackFlowReconciler.BuildDownstreamIndex(liveSpec);
        var nodes = liveSpec.Nodes.ToDictionary(node => node.Id, StringComparer.Ordinal);
        var activeIds = CollectActiveFlowTaskIdsCore();
        var descendantsByWatch = watches.ToDictionary(node => node.Id,
            node => TrackFlowReconciler.DownstreamClosure(node.Id, downstream), StringComparer.Ordinal);
        // A nested watch is armed by the upstream wave. Rearming it on its own would
        // keep the upstream watch's barrier occupied and could race the next upstream wave.
        var waveDriven = watches
            .Where(node => !tasks.TryGetValue(node.Id, out var task) || !FlowConstants.IsWatchPaused(task))
            .SelectMany(node => descendantsByWatch[node.Id])
            .ToHashSet(StringComparer.Ordinal);

        string? RearmBlockReason(FlowNodeSpecDto watch, TaskDto task, out string? waveKey)
        {
            waveKey = task.TriggerRunKey;
            var paused = FlowConstants.IsWatchPaused(task);
            if (!TrackFlowReconciler.IsWaveConverged(descendantsByWatch[watch.Id], nodes, tasks, activeIds))
                return $"Watch '{watch.Id}' is waiting for its downstream wave to finish. Retry after downstream tasks settle.";

            if (watch.When?.After is { Count: > 0 } dependencies)
            {
                waveKey = FlowConstants.SatisfiedWaveKey(dependencies, tasks);
                if (waveKey is null)
                    return $"Watch '{watch.Id}' is waiting for its when.after dependencies to be satisfied.";
                if (!paused && waveDriven.Contains(watch.Id) && waveKey == task.TriggerRunKey)
                    return $"Watch '{watch.Id}' is waiting for a new upstream wave.";
            }
            return null;
        }

        var armedAny = false;
        if (probe is not null)
        {
            if (RearmBlockReason(nodes[probe.TaskKey], probe, out var waveKey) is { } reason)
                throw KernelException.Conflict(reason);
            await ArmWatchAsync(probe, waveKey).ConfigureAwait(false);
        }

        long? nextDue = null;
        foreach (var watch in watches)
        {
            if (tasks.GetValueOrDefault(watch.Id) is not { Status: TaskRunStatus.Done, Outcome: FlowOutcome.Ok, FinishedAtMs: { } finished } task ||
                RearmBlockReason(watch, task, out var waveKey) is not null)
                continue;

            var due = finished + (long)FlowConstants.WatchInterval(watch.Do).TotalMilliseconds;
            if (due > now)
            {
                nextDue = Math.Min(due, nextDue ?? due);
                continue;
            }

            await ArmWatchAsync(task, waveKey).ConfigureAwait(false);
        }

        ScheduleWatchRearmCore(nextDue);
        return armedAny;

        async Task ArmWatchAsync(TaskDto task, string? waveKey)
        {
            var armed = task with
            {
                Ready = true,
                Status = TaskRunStatus.Pending,
                Outcome = FlowOutcome.None,
                OutcomeSummary = null,
                StatusDetail = null,
                Meta = null,
                TriggerRunKey = waveKey,
                StartedAtMs = null,
                FinishedAtMs = null,
                UpdatedAtMs = now
            };
            await _taskCoordinator.PersistAndEmitTaskUpdatedCoreAsync(armed, now, ct).ConfigureAwait(false);
            _taskCoordinator.ReplaceTaskInMemoryCore(armed);
            tasks[task.TaskKey] = armed;
            armedAny = true;
        }
    }

    private bool HasActiveDescendantCore(string watchNodeId)
    {
        var tasks = _taskCoordinator.Snapshot();
        var liveSpec = TrackFlowReconciler.SplitLiveSpec(_flowSpec, tasks).LiveSpec;
        var downstream = TrackFlowReconciler.BuildDownstreamIndex(liveSpec);
        var descendants = TrackFlowReconciler.DownstreamClosure(watchNodeId, downstream);
        if (descendants.Count == 0)
            return false;
        var tasksByKey = TrackFlowReconciler.BuildTasksByKey(tasks, includeArchived: false);
        var activeIds = CollectActiveFlowTaskIdsCore();
        foreach (var id in descendants)
        {
            if (!tasksByKey.TryGetValue(id, out var task))
                continue;
            if (activeIds.Contains(task.Id) ||
                _pendingTaskDispatchApprovals.Contains(task.Id) ||
                task.Status is TaskRunStatus.Running or TaskRunStatus.Verifying ||
                (task.Status == TaskRunStatus.Pending && task.Ready))
                return true;
        }
        return false;
    }

    private void ScheduleWatchRearmCore(long? due)
    {
        if (_watchRearmAtMs == due)
            return;

        _watchRearmTimer?.Cancel();
        _watchRearmTimer?.Dispose();
        _watchRearmTimer = null;
        _watchRearmAtMs = due;
        if (due is not { } at)
            return;

        _watchRearmTimer = CancellationTokenSource.CreateLinkedTokenSource(_actorShutdownCts.Token);
        var ct = _watchRearmTimer.Token;
        _ = TrackBackgroundJob(async () =>
        {
            try
            {
                await WaitUntilWatchTimeAsync(at, ct).ConfigureAwait(false);
                await EnqueueAsync(async _ =>
                {
                    if (ct.IsCancellationRequested)
                        return;
                    _watchRearmAtMs = null;
                    _watchRearmTimer?.Dispose();
                    _watchRearmTimer = null;
                    var lifecycle = _actorShutdownCts.Token;
                    await EvaluateFlowAfterTriggersCoreAsync(lifecycle).ConfigureAwait(false);
                    await _taskCoordinator.ScheduleEligibleTasksCoreAsync(lifecycle).ConfigureAwait(false);
                }, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        });
    }
}
