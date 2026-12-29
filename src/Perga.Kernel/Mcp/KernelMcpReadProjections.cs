using System.Text.Json;
using System.Text.Json.Nodes;
using Perga.Contracts;
using Perga.Kernel.Events;
using Perga.Kernel.Flow;
using Perga.Kernel.Internal;
using static Perga.Kernel.Mcp.KernelMcpReportSupport;

namespace Perga.Kernel.Mcp;

internal static class KernelMcpReadProjections
{
    internal static JsonElement ProjectTrackStatus(TrackStatusDto status, bool compact = false) => JsonHelpers.ToElement(new
    {
        Track = compact ? (object)new JsonObject
        {
            ["id"] = status.Track.Id, ["areaId"] = status.Track.AreaId, ["title"] = status.Track.Title,
            ["closedAtMs"] = status.Track.ClosedAtMs, ["updatedAtMs"] = status.Track.UpdatedAtMs,
            ["originTrackId"] = status.Track.OriginTrackId
        } : status.Track,
        status.State, status.IsWorking, status.IsAgentWorking, status.IsFlowWorking, status.IsFlowWaiting,
        status.HasBlockedSession, status.WorkspaceFailed,
        status.InMemory, status.Workspace, status.ActiveWatches,
        Sessions = status.Sessions.Where(session => session.ArchivedAtMs is null)
            .Select(session => ProjectSession(session, status)),
        Tasks = status.Tasks.Where(task => task.ArchivedAtMs is null)
            .Select(task => ProjectTask(task, includeResult: false)),
        status.OpenAsks,
        status.Terminals,
        status.UnreadMailCount,
        status.PendingApprovals,
        ArchivedSessionCount = status.Sessions.Count(session => session.ArchivedAtMs is not null),
        ArchivedTaskCount = status.Tasks.Count(task => task.ArchivedAtMs is not null)
    });

    private static JsonNode ProjectSession(AgentSessionDto session, TrackStatusDto status)
    {
        var result = JsonSerializer.SerializeToNode(session with { SystemPrompt = null }, JsonHelpers.SerializerOptions)!;
        if (status.Liveness.TryGetValue(session.Id, out var live))
        {
            var liveness = JsonSerializer.SerializeToNode(live, JsonHelpers.SerializerOptions)!;
            if (live.ActiveTurnId is not null && live.LastActivityAtMs is { } last)
                liveness["quietMs"] = Math.Max(0, status.ObservedAtMs - last);
            result["liveness"] = liveness;
        }
        return result;
    }

    internal sealed record TaskListArgs(string? TaskKey, bool IncludeArchived, string Detail);

    internal static TaskListArgs ParseTaskListArgs(JsonElement args)
    {
        string? taskKey = null;
        if (args.TryGetProperty("taskKey", out var key))
        {
            if (key.ValueKind != JsonValueKind.String || key.GetString() is not { Length: > 0 } value)
                throw KernelException.InvalidArgument("Argument 'taskKey' must be a non-empty string.");
            taskKey = value;
        }

        var detail = ReadFormat(args, "detail", taskKey is null ? "summary" : "result");
        if (detail is not ("summary" or "result" or "full"))
            throw KernelException.InvalidArgument("Argument 'detail' must be one of: summary, result, full.");

        return new(taskKey, ReadIncludeArchived(args, defaultValue: false), detail);
    }

    internal static JsonElement ProjectTasks(IReadOnlyList<TaskDto> tasks, TaskListArgs args)
    {
        IEnumerable<TaskDto> selected = tasks;
        if (args.TaskKey is { } key)
        {
            var blockId = FlowConstants.MakeBlockId(key);
            selected = tasks.Where(task => task.TaskKey == key || task.Id == key || task.BlockId == blockId)
                .OrderBy(task => task.ArchivedAtMs is not null)
                .ThenByDescending(task => task.ArchivedAtMs ?? task.UpdatedAtMs)
                .ThenByDescending(task => task.Generation)
                .ThenByDescending(task => task.CreatedAtMs)
                .ThenByDescending(task => task.Id, StringComparer.Ordinal);
            if (!args.IncludeArchived)
                selected = selected.Take(1);
        }
        else if (!args.IncludeArchived)
        {
            selected = tasks.Where(task => task.ArchivedAtMs is null);
        }

        return args.Detail == "full"
            ? JsonHelpers.ToElement(selected)
            : JsonHelpers.ToElement(selected.Select(task => ProjectTask(task, args.Detail == "result")));
    }

    private static TaskProjection ProjectTask(TaskDto task, bool includeResult)
    {
        var outcomeSummary = task.OutcomeSummary ?? task.StatusDetail;
        var summary = new TaskProjection(
            task.Id, task.TaskKey, task.Kind, JsonHelpers.GetStringProperty(task.Context, "title"),
            task.Status, task.Outcome, includeResult ? outcomeSummary : BoundMcpSummary(outcomeSummary),
            task.RunCount, task.SessionId, task.DependsOn.Count > 0 ? task.DependsOn : null,
            task.StartedAtMs, task.FinishedAtMs, task.ArchivedAtMs);
        return includeResult ? summary with
        {
            Generation = task.Generation,
            StatusDetail = task.StatusDetail,
            WorkerResult = task.WorkerResult,
            GateVerdict = SlimGateVerdict(task.GateVerdict),
            Meta = task.Meta,
            SemanticVerdict = task.SemanticVerdict,
            SemanticNote = task.SemanticNote
        } : summary;
    }

    private static JsonElement? SlimGateVerdict(JsonElement? verdict)
    {
        if (verdict is not { ValueKind: JsonValueKind.Object } gate ||
            !gate.TryGetProperty("steps", out var steps) || steps.ValueKind != JsonValueKind.Array)
            return verdict;

        var projection = SelectFields(gate, "v", "passed", "failedReason", "outputExpired");
        projection["steps"] = JsonHelpers.ToElement(steps.EnumerateArray().Select(SlimGateStep));
        return JsonHelpers.ToElement(projection);
    }

    private static JsonElement SlimGateStep(JsonElement step)
    {
        if (step.ValueKind != JsonValueKind.Object)
            return step;

        var projection = SelectFields(step, "name", "cmd", "passed", "exitCode", "outputTail", "outputExpired", "timedOut", "durationMs");
        if (!projection.TryGetValue("outputTail", out var tail) || tail.ValueKind == JsonValueKind.Null)
        {
            foreach (var field in step.EnumerateObject())
            {
                if (field.Name is "stdout" or "stderr")
                    projection[field.Name] = field.Value;
            }
        }
        return JsonHelpers.ToElement(projection);
    }

    private static Dictionary<string, JsonElement> SelectFields(JsonElement source, params string[] names)
    {
        var fields = new Dictionary<string, JsonElement>();
        foreach (var name in names)
        {
            if (source.TryGetProperty(name, out var value))
                fields.Add(name, value);
        }
        return fields;
    }

    internal static (string Format, bool IncludeArchived) ParseFlowReadArgs(JsonElement args)
    {
        var format = ReadFormat(args, "format", "summary");
        if (format is not ("summary" or "spec" or "full"))
            throw KernelException.InvalidArgument("Argument 'format' must be one of: summary, spec, full.");

        return (format, ReadIncludeArchived(args, defaultValue: format == "full"));
    }

    internal static JsonElement ProjectFlow(FlowSnapshotDto snapshot, string format, bool includeArchived)
    {
        if (format == "spec")
            return JsonHelpers.ToElement(new { snapshot.FlowRev, FlowPath = snapshot.FilePath, snapshot.Spec });

        var projection = snapshot.Projection;
        if (format == "full" && includeArchived)
            return JsonHelpers.ToElement(new { snapshot.FlowRev, FlowPath = snapshot.FilePath, snapshot.Spec, snapshot.Projection });

        var summary = format == "summary";
        return JsonHelpers.ToElement(new
        {
            snapshot.FlowRev,
            FlowPath = snapshot.FilePath,
            Spec = summary ? (JsonElement?)null : snapshot.Spec,
            Projection = new
            {
                projection.Rev,
                projection.FilePath,
                Nodes = summary ? SlimFlowNodes(projection.Nodes) : projection.Nodes,
                Archived = includeArchived ? projection.Archived.Select(archived => archived with
                {
                    OutcomeSummary = BoundMcpSummary(archived.OutcomeSummary)
                }).ToArray() : null,
                ArchivedCount = projection.Archived.Count
            }
        });
    }

    internal static IReadOnlyList<FlowNodeProjectionDto> SlimFlowNodes(IReadOnlyList<FlowNodeProjectionDto> nodes) =>
        nodes.Select(node => node with
        {
            Prompt = null,
            OutcomeSummary = BoundMcpSummary(node.OutcomeSummary),
            Gates = node.Gates.Select(gate => gate with { Output = null }).ToArray()
        }).ToArray();

    internal static IReadOnlyList<string>? ReadSessionKinds(JsonElement args)
    {
        if (!args.TryGetProperty("kinds", out var kinds))
            return null;
        if (kinds.ValueKind != JsonValueKind.Array || kinds.GetArrayLength() == 0)
            throw KernelException.InvalidArgument("Argument 'kinds' must be a non-empty array of non-empty strings.");

        var values = new List<string>(kinds.GetArrayLength());
        foreach (var kind in kinds.EnumerateArray())
        {
            if (kind.ValueKind != JsonValueKind.String || kind.GetString() is not { Length: > 0 } value)
                throw KernelException.InvalidArgument("Argument 'kinds' must be a non-empty array of non-empty strings.");
            values.Add(value);
        }
        return values;
    }

    internal static SessionItemsPageDto SlimSessionRead(SessionItemsPageDto page) => page with
    {
        Session = page.Session with { SystemPrompt = null },
        ActiveTurn = page.ActiveTurn is { } activeTurn ? SlimTurn(activeTurn) : null,
        LastTurn = page.LastTurn is { } lastTurn ? SlimTurn(lastTurn) : null,
        Turns = page.Turns?.Select(SlimTurn).ToArray(),
        Activity = page.Activity is { } activity ? SlimActivity(activity) : null
    };

    private static SessionActivityDto SlimActivity(SessionActivityDto activity)
    {
        // On incremental afterSequence reads, TurnActivity leaves Text empty and puts new chunks in Events.
        // Coalesce those chunks into Text so callers keep incremental text without per-token event spam.
        var text = activity.Text;
        if (text.Length == 0)
        {
            var chunks = activity.Events
                .Where(evt => evt.Kind == KernelEventKinds.SessionTextDelta &&
                    evt.Payload.TryGetProperty("delta", out var delta) && delta.ValueKind == JsonValueKind.String)
                .Select(evt => evt.Payload.GetProperty("delta").GetString());
            text = string.Concat(chunks);
        }

        return activity with
        {
            Text = text,
            TextSegments = null,
            Events = activity.Events.Where(evt => evt.Kind is not
                (KernelEventKinds.SessionTextDelta or KernelEventKinds.SessionThinkingDelta)).ToArray()
        };
    }

    internal static IReadOnlyList<SessionSummaryDto> SlimSessionList(IReadOnlyList<SessionSummaryDto> sessions) =>
        sessions.Select(summary => summary with
        {
            Session = summary.Session with { SystemPrompt = null },
            LastTurn = summary.LastTurn is { } lastTurn ? SlimTurn(lastTurn) : null
        }).ToArray();

    private static SessionTurnDto SlimTurn(SessionTurnDto turn) => turn with
    {
        Input = JsonHelpers.EmptyObject,
        ErrorText = BoundMcpSummary(turn.ErrorText)
    };

    private static string? ReadFormat(JsonElement args, string name, string defaultValue) =>
        args.TryGetProperty(name, out var value)
            ? value.ValueKind == JsonValueKind.String ? value.GetString() : null
            : defaultValue;

    private static bool ReadIncludeArchived(JsonElement args, bool defaultValue)
    {
        if (!args.TryGetProperty("includeArchived", out var value))
            return defaultValue;
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw KernelException.InvalidArgument("Argument 'includeArchived' must be a boolean.");
        return value.GetBoolean();
    }

    private sealed record TaskProjection(
        string Id, string TaskKey, string Kind, string? Title, TaskRunStatus Status, FlowOutcome Outcome,
        string? OutcomeSummary, int RunCount, string? SessionId, IReadOnlyList<string>? DependsOn,
        long? StartedAtMs, long? FinishedAtMs, long? ArchivedAtMs)
    {
        public int? Generation { get; init; }
        public string? StatusDetail { get; init; }
        public JsonElement? WorkerResult { get; init; }
        public JsonElement? GateVerdict { get; init; }
        public JsonElement? Meta { get; init; }
        public SemanticVerdict? SemanticVerdict { get; init; }
        public string? SemanticNote { get; init; }
    }
}
