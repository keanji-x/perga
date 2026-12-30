using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Kernel;

public abstract record InteropPrincipal
{
    public sealed record Human(string UserId = "local-owner", string Username = "local-owner") : InteropPrincipal;
    public sealed record Session(string TrackId, string SessionId, bool IsLead, string? BoundTaskId,
        int SpawnDepth, string Token, string? RuntimeBindingId) : InteropPrincipal
    {
        internal string? AuthorizedPolicyGeneration { get; init; }
    }
}

public static class SessionPolicy
{
    public const int MaxSessionSpawnDepth = 2;

    public static void RequireSend(InteropPrincipal principal, AgentSessionDto target, AgentSessionDto? caller,
        bool steer, bool targetIsTaskOwned)
    {
        if (principal is InteropPrincipal.Human) return;
        RequireAccess(principal, target, caller, write: false);
        if (principal is InteropPrincipal.Session { BoundTaskId: not null })
            throw KernelException.Forbidden("Only an active independent session may send messages.");
        if (caller!.Id == target.Id) throw KernelException.Forbidden("A session cannot send messages to itself.");
        if (Owns(caller, target)) return;
        if (steer) throw KernelException.Forbidden("Only the conversation owner may steer an active turn.");
        if (targetIsTaskOwned) throw KernelException.Forbidden("Only the Track owner may send messages to a task-owned worker.");
    }

    internal static bool Owns(AgentSessionDto caller, AgentSessionDto target) =>
        caller.TrackId == target.TrackId && (target.ParentSessionId == caller.Id || caller.IsLead);

    public static void RequireAccess(InteropPrincipal principal, AgentSessionDto target,
        AgentSessionDto? caller, bool write, bool activeTurn = false, bool destructive = false)
    {
        if (AccessError(principal, target, caller, write, activeTurn, destructive) is { } error)
            throw KernelException.Forbidden(error);
    }

    public static bool CanAccess(InteropPrincipal principal, AgentSessionDto target,
        AgentSessionDto? caller, bool write, bool activeTurn = false, bool destructive = false) =>
        AccessError(principal, target, caller, write, activeTurn, destructive) is null;

    private static string? AccessError(InteropPrincipal principal, AgentSessionDto target,
        AgentSessionDto? caller, bool write, bool activeTurn, bool destructive)
    {
        if (principal is InteropPrincipal.Human) return null;
        var identity = (InteropPrincipal.Session)principal;
        if (caller is null || caller.Id != identity.SessionId || caller.TrackId != identity.TrackId || caller.ArchivedAtMs is not null)
            return "The caller must be an active session.";
        if (!write) return null;
        if (caller.TrackId != target.TrackId)
            return "The session is outside the caller's ownership tree.";
        var self = caller.Id == target.Id;
        if (self && (activeTurn || destructive))
            return "A session cannot modify or interrupt its own execution.";
        if (!self && Owns(caller, target)) return null;
        return "The session is outside the caller's ownership tree.";
    }

    public static void RequireCreate(InteropPrincipal principal, AgentSessionDto? caller, string trackId,
        bool callerIsTaskOwned = false, int maxDepth = MaxSessionSpawnDepth)
    {
        if (principal is InteropPrincipal.Human) return;
        if (caller is null || caller.TrackId != trackId || caller.ArchivedAtMs is not null ||
            callerIsTaskOwned || principal is InteropPrincipal.Session { BoundTaskId: not null })
            throw KernelException.Forbidden("Only an active independent session may create children.");
        if (caller.SpawnDepth >= maxDepth)
            throw KernelException.Forbidden("The maximum session spawn depth has been reached.");
    }
}
