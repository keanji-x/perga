using Perga.Contracts;

namespace Perga.Kernel.Ports;

public enum FlowCompactOutcomeKind
{
    Compacted,
    Skipped,
    Failed,
    Blocked,
    AwaitingRecovery
}

public sealed record FlowCompactResult(
    FlowCompactOutcomeKind Kind,
    string Summary,
    string? TargetTrackId = null,
    string? TargetSessionId = null,
    int? TargetEpoch = null)
{
    public static FlowCompactResult Compacted(string trackId, string sessionId, int epoch, string summary) =>
        new(FlowCompactOutcomeKind.Compacted, summary, trackId, sessionId, epoch);

    public static FlowCompactResult Skipped(string trackId, string? sessionId, int? epoch, string reason) =>
        new(FlowCompactOutcomeKind.Skipped, reason, trackId, sessionId, epoch);

    public static FlowCompactResult Failed(string? trackId, string? sessionId, string reason, int? epoch = null) =>
        new(FlowCompactOutcomeKind.Failed, reason, trackId, sessionId, epoch);

    public static FlowCompactResult Blocked(string? trackId, string? sessionId, string reason, int? epoch = null) =>
        new(FlowCompactOutcomeKind.Blocked, reason, trackId, sessionId, epoch);

    public static FlowCompactResult AwaitingRecovery(string trackId, string sessionId, int epoch, string detail) =>
        new(FlowCompactOutcomeKind.AwaitingRecovery, detail, trackId, sessionId, epoch);
}

public enum FlowCompactRecoveryStatus
{
    StillUnknown,
    RecoveredResetContext,
    RecoveredCompacted,
    RecoveredReconnected,
    Unavailable
}

public sealed record FlowCompactRecoveryInspection(
    FlowCompactRecoveryStatus Status,
    string Detail);

/// <summary>Executes cross-track Flow actions (child Lead compaction and cross-track mail delivery).</summary>
public interface IFlowCrossTrackActions
{
    Task<FlowCompactResult> CompactChildLeadAsync(
        TrackDto parent,
        FlowDoSpecDto action,
        string compactKey,
        Func<string, string, int, int, CancellationToken, Task<bool>> onCompactionReserved,
        CancellationToken ct,
        Func<string, string, int, string, CancellationToken, Task<bool>>? onAwaitingRecovery = null);

    Task<FlowCompactRecoveryInspection> InspectChildCompactionAsync(
        string parentTrackId,
        string targetTrackId,
        string targetSessionId,
        int recordedEpoch,
        string? compactKey,
        CancellationToken ct);

    Task<MailDto> SendMailAsync(
        TrackDto parent,
        string nodeId,
        string taskId,
        int runCount,
        FlowDoSpecDto action,
        CancellationToken ct);
}
