using System.Text.Json;
using System.Text.RegularExpressions;
using Perga.Contracts;

namespace Perga.Kernel.Flow;

public static partial class FlowConstants
{
    public const string FlowBlockIdPrefix = "flow:";
    public const string FlowScheduleIdPrefix = "flow:";
    public const string SchemaPointer = "../../schemas/flow.v1.schema.json";

    [GeneratedRegex(@"\$\{inputs\.([A-Za-z0-9_.-]+)\}", RegexOptions.CultureInvariant)]
    public static partial Regex InputInterpolationRegex();

    public static bool IsFlowTask(TaskDto task) =>
        task.BlockId == MakeBlockId(NodeIdForTask(task)) &&
        task.Context is { ValueKind: JsonValueKind.Object } context &&
        context.TryGetProperty("flowNode", out var marker) && marker.ValueKind == JsonValueKind.True;

    public static bool IsFlowSessionReuse(TaskDto task) =>
        IsFlowTask(task) &&
        task.Context is { ValueKind: JsonValueKind.Object } context &&
        context.TryGetProperty("reuseSession", out var reuse) &&
        reuse.ValueKind == JsonValueKind.True;

    public static string MakeBlockId(string nodeId) => FlowBlockIdPrefix + nodeId;
    public static string MakeScheduleId(string nodeId) => FlowScheduleIdPrefix + nodeId;
    internal static string MakeArchivedTaskKey(string taskId) => "@archived:" + taskId;

    public static string NodeIdForTask(TaskDto task) =>
        task.ArchivedAtMs is not null && task.TaskKey == MakeArchivedTaskKey(task.Id) &&
        task.BlockId.StartsWith(FlowBlockIdPrefix, StringComparison.Ordinal)
            ? task.BlockId[FlowBlockIdPrefix.Length..] : task.TaskKey;

    public static string FormatOutcome(FlowOutcome outcome) => outcome switch
    {
        FlowOutcome.Ok => "ok",
        FlowOutcome.Attention => "attention",
        FlowOutcome.Blocked => "blocked",
        _ => "none"
    };

    public static bool IsRepeatingWatch(FlowNodeSpecDto node) => node.Do.Kind == "watch" && node.Do.Repeat == true;

    internal static bool IsWatchPaused(TaskDto task) => task.Outcome is FlowOutcome.Attention or FlowOutcome.Blocked;

    public static bool IsRecurringSource(FlowNodeSpecDto node) =>
        !node.Canceled && (node.When?.Cron is not null || IsRepeatingWatch(node));

    public static TimeSpan WatchInterval(FlowDoSpecDto action) =>
        FlowSyntax.TryParseDuration(action.Interval ?? FlowSyntax.DefaultWatchInterval, out var interval)
            ? interval : TimeSpan.FromSeconds(60);

    public static TimeSpan? WatchInitialDelay(FlowDoSpecDto action) =>
        FlowSyntax.TryParseDuration(action.InitialDelay, out var delay) ? delay : null;

    public static double? WatchTimeoutSeconds(FlowDoSpecDto action) =>
        FlowSyntax.TryParseDuration(FlowSyntax.WatchTimeout(action), out var timeout, allowDays: true)
            ? timeout.TotalSeconds : null;

    public static TimeSpan WatchProbeTimeout(FlowDoSpecDto action)
    {
        if (!FlowSyntax.TryParseDuration(action.ProbeTimeout, out var timeout))
            FlowSyntax.TryParseDuration(FlowSyntax.DefaultWatchProbeTimeout, out timeout);
        return TimeSpan.FromSeconds(Math.Clamp(timeout.TotalSeconds,
            FlowSyntax.MinWatchProbeTimeoutSeconds, FlowSyntax.MaxWatchProbeTimeoutSeconds));
    }

    internal static string? SatisfiedWaveKey(IReadOnlyList<FlowAfterRefDto> dependencies, Dictionary<string, TaskDto> tasks) =>
        dependencies.All(dep => tasks.TryGetValue(dep.Node, out var upstream) &&
            upstream.ArchivedAtMs is null && OutcomeMatchesCondition(upstream, dep.On))
            ? ComputeWaveTriggerKey(dependencies, tasks) : null;

    public static bool TryParseOutcome(string? raw, out FlowOutcome outcome)
    {
        switch (raw?.Trim().ToLowerInvariant())
        {
            case "ok":
                outcome = FlowOutcome.Ok;
                return true;
            case "attention":
                outcome = FlowOutcome.Attention;
                return true;
            case "blocked":
                outcome = FlowOutcome.Blocked;
                return true;
            default:
                outcome = FlowOutcome.None;
                return false;
        }
    }

    public static bool OutcomeMatchesCondition(TaskDto depTask, string? condition)
    {
        if (depTask.RunCount <= 0)
        {
            return false;
        }

        if (depTask.Status is not (TaskRunStatus.Done or TaskRunStatus.Failed))
        {
            return false;
        }

        var effectiveOutcome = depTask.Outcome != FlowOutcome.None
            ? depTask.Outcome
            : depTask.Status == TaskRunStatus.Failed
                ? FlowOutcome.Attention
                : FlowOutcome.Ok;

        var normalized = string.IsNullOrWhiteSpace(condition) ? "ok" : condition.Trim().ToLowerInvariant();
        return normalized switch
        {
            "any" => effectiveOutcome is FlowOutcome.Ok or FlowOutcome.Attention or FlowOutcome.Blocked,
            "ok" => effectiveOutcome == FlowOutcome.Ok,
            "attention" => effectiveOutcome == FlowOutcome.Attention,
            "blocked" => effectiveOutcome == FlowOutcome.Blocked,
            _ => false
        };
    }

    public static string? InterpolateInputs(string? text, JsonElement inputs)
    {
        if (string.IsNullOrEmpty(text) || !text.Contains("${inputs.", StringComparison.Ordinal))
        {
            return text;
        }

        if (inputs.ValueKind != JsonValueKind.Object)
        {
            return text;
        }

        return InputInterpolationRegex().Replace(text, match =>
        {
            var path = match.Groups[1].Value;
            if (!TryResolveInputPath(inputs, path, out var val))
            {
                return match.Value;
            }

            return val.ValueKind switch
            {
                JsonValueKind.String => val.GetString() ?? string.Empty,
                JsonValueKind.Number => val.GetRawText(),
                JsonValueKind.True => "true",
                JsonValueKind.False => "false",
                JsonValueKind.Null => string.Empty,
                _ => val.GetRawText()
            };
        });
    }

    private static bool TryResolveInputPath(JsonElement root, string path, out JsonElement value)
    {
        var current = root;
        foreach (var part in path.Split('.'))
        {
            if (current.ValueKind != JsonValueKind.Object || !current.TryGetProperty(part, out current))
            {
                value = default;
                return false;
            }
        }

        value = current;
        return true;
    }

    public static string ComputeWaveTriggerKey(IReadOnlyList<FlowAfterRefDto> after, IReadOnlyDictionary<string, TaskDto> tasksByKey)
    {
        var parts = new List<string>(after.Count);
        foreach (var dep in after.OrderBy(a => a.Node, StringComparer.Ordinal))
        {
            var runCount = tasksByKey.TryGetValue(dep.Node, out var depTask) ? depTask.RunCount : 0;
            parts.Add($"{dep.Node}#{runCount}");
        }

        return string.Join(",", parts);
    }

    public static string? ExtractTailLine(string? stdout, string? stderr, int maxChars = 400)
    {
        var combined = string.IsNullOrWhiteSpace(stderr)
            ? stdout ?? string.Empty
            : string.IsNullOrWhiteSpace(stdout)
                ? stderr!
                : $"{stdout}\n{stderr}";
        var trimmed = combined.Trim();
        if (trimmed.Length == 0)
        {
            return null;
        }

        if (trimmed.Length <= maxChars)
        {
            return trimmed;
        }

        return trimmed[^maxChars..].TrimStart();
    }
}

internal sealed class ActiveWatchState(
    string taskId,
    string nodeId,
    CancellationTokenSource cts,
    bool isCommandWatch,
    bool repeat,
    FlowWatchProgressDto initialProgress)
{
    private readonly object _probeGate = new();
    private CancellationTokenSource? _sleep;
    private bool _isProbing;
    private bool _reprobeRequested;
    private bool _wakeImmediately;
    private bool _resetProbeErrors;
    private bool _deferredForProbe;

    public string TaskId { get; } = taskId;
    public string NodeId { get; } = nodeId;
    public CancellationTokenSource Cts { get; } = cts;
    public bool IsCommandWatch { get; } = isCommandWatch;
    public bool HoldsWorkspace { get; set; }
    public bool Repeat { get; } = repeat;
    public FlowWatchProgressDto Progress { get; set; } = initialProgress;
    public long? LastPersistedCheckAtMs { get; set; }
    public Task? Execution { get; set; }

    public bool RequestProbe()
    {
        lock (_probeGate)
        {
            if (_isProbing)
            {
                _reprobeRequested = true;
                return true;
            }

            _wakeImmediately = _resetProbeErrors = true;
            _sleep?.Cancel();
            return false;
        }
    }

    public bool BeginProbe()
    {
        lock (_probeGate)
        {
            _isProbing = true;
            var reset = _resetProbeErrors;
            _wakeImmediately = _resetProbeErrors = false;
            _deferredForProbe = false;
            return reset;
        }
    }

    public void MarkDeferred()
    {
        lock (_probeGate) _deferredForProbe = true;
    }

    public void WakeIfDeferred()
    {
        lock (_probeGate)
        {
            if (!_deferredForProbe) return;
            _wakeImmediately = true;
            _sleep?.Cancel();
        }
    }

    public bool HasQueuedReprobe
    {
        get { lock (_probeGate) return _reprobeRequested; }
    }

    public void EndProbe()
    {
        lock (_probeGate)
        {
            _isProbing = false;
            if (_reprobeRequested)
                _wakeImmediately = _resetProbeErrors = true;
            _reprobeRequested = false;
        }
    }

    public async Task SleepAsync(Func<CancellationToken, Task> wait, CancellationToken ct)
    {
        CancellationTokenSource sleep;
        lock (_probeGate)
        {
            if (_wakeImmediately)
                return;
            sleep = _sleep = CancellationTokenSource.CreateLinkedTokenSource(ct);
        }

        try
        {
            await wait(sleep.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (sleep.IsCancellationRequested && !ct.IsCancellationRequested) { }
        finally
        {
            lock (_probeGate)
            {
                _sleep = null;
                sleep.Dispose();
            }
        }
    }
}
