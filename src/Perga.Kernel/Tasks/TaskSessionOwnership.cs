using Perga.Contracts;
using Perga.Kernel.Flow;

namespace Perga.Kernel.Tasks;

public static class TaskSessionOwnership
{
    public static bool UsesBorrowedSession(TaskDto task) =>
        FlowConstants.IsFlowTask(task) && (task.Kind == "flow_wake" || FlowConstants.IsFlowSessionReuse(task));

    public static bool OwnsSessionLifecycle(TaskDto task) =>
        task.SessionId is not null && !UsesBorrowedSession(task);

    public static bool DefaultsSettlementToLead(TaskDto task, string? sessionParentId) =>
        sessionParentId is null || OwnsSessionLifecycle(task) || FlowConstants.IsFlowSessionReuse(task) ||
        // A failed explicit wake is a Flow failure even when it borrowed a session.
        (task is { Kind: "flow_wake", Status: TaskRunStatus.Failed } && FlowConstants.IsFlowTask(task));
}
