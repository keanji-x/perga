using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Kernel.Tasks;

namespace Perga.Kernel;

internal sealed record TrackActivity(bool IsAgentWorking, bool IsFlowWorking, bool IsFlowWaiting,
    bool WorkspaceFailed, IReadOnlyList<AgentSessionDto> BlockingSessions)
{
    public bool IsWorking => IsAgentWorking || IsFlowWorking;

    internal static string State(long? closedAtMs, bool blocked, bool workspaceFailed, int asks, int approvals, bool working) =>
        closedAtMs is not null ? "closed" :
        blocked || workspaceFailed ? "blocked" :
        asks + approvals > 0 ? "waiting_input" :
        working ? "working" : "idle";

    internal static TrackActivity Measure(TrackDto track, IEnumerable<AgentSessionDto> sessions,
        IReadOnlyList<TaskDto> tasks, WorkspacePreparation? workspace, Func<string, TaskDto?> owner,
        Func<string, bool> hasActiveOrDispatching)
    {
        if (track.ClosedAtMs is not null) return new(false, false, false, false, []);
        var agent = false;
        var flow = workspace?.Phase is WorkspacePreparationPhase.Pending or WorkspacePreparationPhase.Provisioning or
            WorkspacePreparationPhase.Mounting or WorkspacePreparationPhase.Initializing or WorkspacePreparationPhase.Provisioned;
        var waiting = false;
        foreach (var task in tasks)
        {
            if (string.Equals(task.Kind, "flow_watch", StringComparison.OrdinalIgnoreCase))
                waiting |= task.Status == TaskRunStatus.Running;
            else if (task.Status is TaskRunStatus.Running or TaskRunStatus.Verifying)
                flow = true;
        }

        List<AgentSessionDto> blocked = [];
        foreach (var session in sessions)
        {
            if (session.ArchivedAtMs is not null) continue;
            var status = session.Status.ToLowerInvariant();
            if (status == "unknown" && owner(session.Id)?.Status is null or TaskRunStatus.Running or TaskRunStatus.Verifying)
                blocked.Add(session);
            if (status is not ("queued" or "running" or "stopping" or "compacting") && !hasActiveOrDispatching(session.Id))
                continue;

            // A canceled run can still hold its lease during teardown, beyond SQLite's active ownership window.
            if (owner(session.Id) is { Status: TaskRunStatus.Pending or TaskRunStatus.Running or TaskRunStatus.Verifying } task &&
                TaskSessionOwnership.OwnsSessionLifecycle(task))
                flow = true;
            else
                agent = true;
        }
        return new(agent, flow, waiting, workspace?.Phase is WorkspacePreparationPhase.Failed or WorkspacePreparationPhase.Unknown, blocked);
    }
}
