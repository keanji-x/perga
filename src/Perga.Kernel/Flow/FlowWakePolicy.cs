using System.Globalization;
using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel.Flow;

/// <summary>Decides whether a Flow settlement needs Lead attention or is claimed by its graph.</summary>
internal static class FlowWakePolicy
{
    internal static ValueTask<bool> ShouldSuppressDefaultWake(
        FlowSpecDto liveSpec, IReadOnlyDictionary<string, TaskDto> tasksByKey, TaskDto settledTask,
        string? leadSessionId, AgentSessionDto? session, bool hasDataOutput, bool isStartupFailure,
        Func<Task<bool>> upstreamWakeWillRelease)
    {
        if (!FlowConstants.IsFlowTask(settledTask) || settledTask.Status == TaskRunStatus.Canceled)
            return ValueTask.FromResult(false);

        if (settledTask.Outcome == FlowOutcome.Ok &&
            (hasDataOutput || settledTask.Kind is "flow_track" or "flow_wake"))
            return ValueTask.FromResult(true);

        if (isStartupFailure ||
            (session is { NotifyParent: "task_settled", ParentSessionId: { } parent } && parent != leadSessionId))
            return ValueTask.FromResult(false);

        var matching = MatchingDownstreamNodes(liveSpec, settledTask).Where(CanConsumeWave);
        var singleParent = matching.Where(node => node.When!.After!.Count == 1);
        return settledTask.Kind switch
        {
            "flow_watch" => ValueTask.FromResult(matching.Any()),
            "flow_wake" => singleParent.Any() ? ValueTask.FromResult(true) : new(upstreamWakeWillRelease()),
            _ => ValueTask.FromResult(singleParent.Any(node => !IsLeadWakeNode(node, leadSessionId)))
        };

        bool CanConsumeWave(FlowNodeSpecDto node)
        {
            if (!tasksByKey.TryGetValue(node.Id, out var downstream) || downstream.Status == TaskRunStatus.Canceled ||
                (FlowConstants.IsRepeatingWatch(node) && FlowConstants.IsWatchPaused(downstream)))
                return false;

            return downstream.Status == TaskRunStatus.Pending ||
                downstream.TriggerRunKey != FlowConstants.ComputeWaveTriggerKey(node.When!.After!, tasksByKey);
        }
    }

    internal static bool ClaimsUpstreamWakesOnStart(FlowNodeSpecDto node, string? leadSessionId) =>
        !node.Canceled && node.When?.After is { Count: > 1 } && !IsLeadWakeNode(node, leadSessionId);

    private static IEnumerable<FlowNodeSpecDto> MatchingDownstreamNodes(FlowSpecDto spec, TaskDto settledTask) =>
        spec.Nodes.Where(node => !node.Canceled && node.When?.After?.Any(dep =>
            dep.Node == settledTask.TaskKey && FlowConstants.OutcomeMatchesCondition(settledTask, dep.On)) == true);

    internal static bool IsPendingLeadTaskWake(TrackWake wake, string leadId) =>
        wake.State == TrackWakeStates.Pending && wake.Kind == TrackWakeKinds.TaskSettled &&
        (wake.TargetSessionId is null || wake.TargetSessionId == leadId);

    internal static IReadOnlyCollection<string> GetDeferredLeadWakeIds(
        FlowSpecDto spec, IReadOnlyList<TaskDto> tasks, IReadOnlyList<TrackWake> pending,
        string leadSessionId, IReadOnlyList<TrackScheduleDto> schedules)
    {
        var activeById = tasks.Where(task => task.ArchivedAtMs is null).ToDictionary(task => task.Id, StringComparer.Ordinal);
        return pending.Where(wake => FindWakeSettlement(wake, activeById) is { } task &&
            HasPendingClaimingDownstream(spec, tasks, task, leadSessionId, schedules)).Select(wake => wake.Id).ToArray();
    }

    internal static bool HasReleasableUpstreamWake(
        FlowSpecDto spec, IReadOnlyList<TaskDto> tasks, TaskDto failedWake, IReadOnlyList<TrackWake> pending,
        string leadSessionId, IReadOnlyList<TrackScheduleDto> schedules)
    {
        // Evaluate which upstream notifications can be delivered once the wake's failure is persisted.
        var settledTasks = tasks.Select(task => task.Id == failedWake.Id ? failedWake : task).ToArray();
        var activeById = settledTasks.Where(task => task.ArchivedAtMs is null).ToDictionary(task => task.Id, StringComparer.Ordinal);
        return pending.Any(wake => FindWakeSettlement(wake, activeById) is { } upstream &&
            !HasPendingClaimingDownstream(spec, settledTasks, upstream, leadSessionId, schedules));
    }

    private static TaskDto? FindWakeSettlement(TrackWake wake, IReadOnlyDictionary<string, TaskDto> activeById)
    {
        // Startup failures have a separate identity even when they reuse a run count.
        var parts = wake.CoalesceKey?.Split(':');
        return parts is ["task", var taskId, var run] &&
            int.TryParse(run, NumberStyles.None, CultureInfo.InvariantCulture, out var runCount) &&
            activeById.TryGetValue(taskId, out var task) && task.RunCount == runCount
            ? task : null;
    }

    internal static HashSet<string> GetUpstreamWakeKeys(string waveKey, IReadOnlyDictionary<string, TaskDto> tasksByKey)
    {
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var segment in waveKey.Split(','))
        {
            var separator = segment.IndexOf('#');
            if (separator > 0 &&
                int.TryParse(segment.AsSpan(separator + 1), NumberStyles.None, CultureInfo.InvariantCulture, out var runCount) &&
                tasksByKey.TryGetValue(segment[..separator], out var task) && task.ArchivedAtMs is null &&
                task.RunCount == runCount && FlowConstants.IsFlowTask(task))
                keys.Add(TrackWakeRequests.TaskSettledKey(task.Id, runCount));
        }

        return keys;
    }

    private static bool HasPendingClaimingDownstream(
        FlowSpecDto spec,
        IReadOnlyList<TaskDto> tasks,
        TaskDto settledTask,
        string leadSessionId,
        IReadOnlyList<TrackScheduleDto> schedules)
    {
        if (!FlowConstants.IsFlowTask(settledTask) || settledTask.ArchivedAtMs is not null)
            return false;

        var subscriptions = MatchingDownstreamNodes(spec, settledTask).ToArray();
        if (subscriptions.Length == 0)
            return false;

        var nodesById = spec.Nodes.ToDictionary(node => node.Id, StringComparer.Ordinal);
        var tasksByKey = TrackFlowReconciler.BuildTasksByKey(tasks);
        var activeClocks = schedules.Where(schedule => schedule.NodeKey is not null &&
                schedule.State == TrackScheduleStates.Active && schedule.NextFireAtMs is not null)
            .Select(schedule => schedule.NodeKey!).ToHashSet(StringComparer.Ordinal);
        var inactiveSources = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in spec.Nodes)
        {
            if ((node.When?.Cron is not null || node.When?.At is not null) && !activeClocks.Contains(node.Id))
                inactiveSources.Add(node.Id);
            if (FlowConstants.IsRepeatingWatch(node) && tasksByKey.TryGetValue(node.Id, out var watch) &&
                watch.ArchivedAtMs is null && FlowConstants.IsWatchPaused(watch))
                inactiveSources.Add(node.Id);
        }

        var recurring = TrackFlowReconciler.BuildRecurringClosure(
            spec, TrackFlowReconciler.BuildDownstreamIndex(spec), inactiveSources);
        var reachable = new Dictionary<FlowAfterRefDto, bool>();
        var visiting = new HashSet<FlowAfterRefDto>();
        var waveMember = $"{settledTask.TaskKey}#{settledTask.RunCount}";
        return subscriptions.Any(node => tasksByKey.TryGetValue(node.Id, out var downstream) &&
            downstream is { ArchivedAtMs: null, Status: not TaskRunStatus.Canceled } &&
            !(FlowConstants.IsRepeatingWatch(node) && FlowConstants.IsWatchPaused(downstream)) &&
            CanClaimWave(node, downstream));

        bool CanClaimWave(FlowNodeSpecDto node, TaskDto downstream)
        {
            if (downstream.TriggerRunKey?.Split(',').Contains(waveMember, StringComparer.Ordinal) == true)
            {
                if (IsTerminal(downstream))
                    return false;
                // A join can still own pending wakes if its start-time cleanup failed.
                if (downstream.Status is TaskRunStatus.Running or TaskRunStatus.Verifying && !IsLeadWakeNode(node, leadSessionId))
                    return ClaimsUpstreamWakesOnStart(node, leadSessionId);
            }
            return CanSatisfyAfter(node.When!.After!);
        }

        bool CanSatisfyAfter(IReadOnlyList<FlowAfterRefDto> dependencies) =>
            HaveCompatibleOutcomes(dependencies) && dependencies.All(CanSatisfy);

        bool CanSatisfy(FlowAfterRefDto dependency)
        {
            if (reachable.TryGetValue(dependency, out var known))
                return known;
            if (!visiting.Add(dependency))
                return false;

            var result = CanSatisfyCore(dependency);
            visiting.Remove(dependency);
            return reachable[dependency] = result;
        }

        bool CanSatisfyCore(FlowAfterRefDto dependency)
        {
            if (!nodesById.TryGetValue(dependency.Node, out var upstream) || upstream.Canceled ||
                !tasksByKey.TryGetValue(dependency.Node, out var task) ||
                task.ArchivedAtMs is not null || task.Status == TaskRunStatus.Canceled)
                return false;
            if (FlowConstants.OutcomeMatchesCondition(task, dependency.On))
                return true;
            if (FlowConstants.IsRepeatingWatch(upstream) && FlowConstants.IsWatchPaused(task))
                return false;
            if (upstream.Do.Kind == "watch" && FlowConstants.WatchTimeoutSeconds(upstream.Do) is null)
                return false;
            if (task.Status is TaskRunStatus.Running or TaskRunStatus.Verifying)
                return true;
            if (IsTerminal(task) && !recurring.Contains(upstream.Id))
                return false;

            // A clock's final occurrence can already be armed even though the clock is exhausted.
            if (!task.Ready && inactiveSources.Contains(upstream.Id))
                return false;
            return upstream.When?.After is not { } after || CanSatisfyAfter(after);
        }

        static bool IsTerminal(TaskDto task) =>
            task.Status is TaskRunStatus.Done or TaskRunStatus.Failed or TaskRunStatus.Canceled;
    }

    private static bool HaveCompatibleOutcomes(IReadOnlyList<FlowAfterRefDto> dependencies)
    {
        if (dependencies.Count < 2)
            return true;

        var outcomesByNode = new Dictionary<string, FlowOutcome>(StringComparer.Ordinal);
        foreach (var dependency in dependencies)
        {
            var condition = string.IsNullOrWhiteSpace(dependency.On) ? "ok" : dependency.On.Trim();
            if (!FlowConstants.TryParseOutcome(condition, out var outcome))
                continue;
            if (outcomesByNode.TryGetValue(dependency.Node, out var previous) && previous != outcome)
                return false;
            outcomesByNode[dependency.Node] = outcome;
        }
        return true;
    }

    private static bool IsLeadWakeNode(FlowNodeSpecDto node, string? leadSessionId) =>
        node.Do is { Kind: "wake", Session: var target } &&
        (string.Equals(target, "lead", StringComparison.Ordinal) ||
         (!string.IsNullOrWhiteSpace(leadSessionId) && string.Equals(target, leadSessionId, StringComparison.Ordinal)));
}
