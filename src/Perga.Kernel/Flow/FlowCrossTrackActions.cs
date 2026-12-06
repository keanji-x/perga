using System.Globalization;
using Perga.Contracts;

namespace Perga.Kernel.Flow;

internal static class FlowCompactAction
{
    internal static string CreateKey(string parentTrackId, string nodeId, string taskId, int runCount) =>
        FormattableString.Invariant($"flow_compact:{parentTrackId}:{nodeId}:{taskId}:r{runCount}");

    internal static FlowDoSpecDto Interpolate(FlowNodeSpecDto node, Func<string?, string?> resolve)
    {
        var action = node.Do;
        return action with
        {
            TrackId = resolve(action.TrackId)?.Trim(),
            MinIdle = action.MinIdle?.Trim()
        };
    }

    internal static string FormatElapsed(long elapsedMs)
    {
        if (elapsedMs < 0) elapsedMs = 0;
        var span = TimeSpan.FromMilliseconds(elapsedMs);
        if (span.TotalDays >= 1)
            return $"{span.TotalDays.ToString("0.#", CultureInfo.InvariantCulture)}d";
        if (span.TotalHours >= 1)
            return $"{span.TotalHours.ToString("0.#", CultureInfo.InvariantCulture)}h";
        if (span.TotalMinutes >= 1)
            return $"{span.TotalMinutes.ToString("0.#", CultureInfo.InvariantCulture)}m";
        return $"{Math.Max(0, (long)Math.Floor(span.TotalSeconds)).ToString(CultureInfo.InvariantCulture)}s";
    }
}

internal static class FlowMailAction
{
    internal static FlowDoSpecDto Interpolate(FlowNodeSpecDto node, Func<string?, string?> resolve)
    {
        var action = node.Do;
        return action with
        {
            ToTrackId = resolve(action.ToTrackId)?.Trim(),
            Summary = resolve(action.Summary),
            Body = resolve(action.Body)
        };
    }
}

internal static class FlowCompactPhases
{
    public const string PendingStart = "pending_start";
    public const string Compacting = "compacting";
    public const string AwaitingRecovery = "awaiting_recovery";
}

internal sealed record FlowCompactRunState(
    string Phase,
    FlowDoSpecDto Action,
    string? TargetTrackId = null,
    string? TargetSessionId = null,
    int? TargetEpoch = null,
    string? Detail = null,
    int? TargetTurnIndex = null,
    string? CompactKey = null);
