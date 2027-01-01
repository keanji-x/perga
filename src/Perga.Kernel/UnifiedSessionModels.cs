using System.Text.Json;
using System.Text.Json.Serialization;
using Perga.Contracts;

namespace Perga.Kernel;

[JsonConverter(typeof(OptionalStringConverter))]
public readonly record struct OptionalString(string? Value)
{
    public bool IsSet { get; } = true;
}

public sealed class OptionalStringConverter : JsonConverter<OptionalString>
{
    public override bool HandleNull => true;
    public override OptionalString Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) => new(reader.GetString());
    public override void Write(Utf8JsonWriter writer, OptionalString value, JsonSerializerOptions options) => writer.WriteStringValue(value.Value);
}

public sealed record SessionListFilter(bool IncludeArchived = false, string? ParentSessionId = null);
public sealed record SessionReadQuery(long AfterId = 0, long? BeforeId = null, int Limit = 20,
    bool Latest = false, string? ActivityTurnId = null, long? AfterSequence = null, int WaitMs = 0,
    IReadOnlyList<string>? Kinds = null);
public sealed record UpdateSessionRequest(long? ExpectedConfigVersion = null, string? Title = null, bool? Archived = null,
    string? Provider = null, OptionalString Model = default, OptionalString ReasoningEffort = default,
    OptionalString PermissionMode = default);
public sealed record SendSessionMessageRequest(string? Content = null, string? RequestKey = null, string Mode = "default",
    string? TurnId = null, string? MessageId = null, int? ExpectedEpoch = null)
{
    [System.Text.Json.Serialization.JsonIgnore]
    public IReadOnlyList<byte[]>? Images { get; init; }
}
public sealed record SessionMessageReceipt(string MessageId, string SessionId, string? TurnId, string Delivery, bool Replay = false);
public sealed record SessionControlRequest(string Action, string? TurnId = null, int? ExpectedEpoch = null);
public sealed record RespondInteractionRequest(string? ExecutionId = null, string? OptionId = null, JsonElement? Answers = null);
public sealed record SessionInteractionResult(string Id, string Kind);
// Offset is the start of the retained text within this message, in UTF-16 code units like Length.
public readonly record struct SessionTextSegment(long Sequence, int Length, int Offset = 0);
public sealed record SessionActivityDto(string? TurnId, long Sequence, bool Reset, IReadOnlyList<WorkerActivityEvent> Events,
    string Text, bool Truncated, IReadOnlyList<SessionTextSegment>? TextSegments = null);
public sealed record SessionSummaryDto(AgentSessionDto Session, string State, string? ReadonlyReason,
    bool WorkerPaused, SessionTurnDto? LastTurn, int PendingInteractionCount, string? TaskId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] SessionLivenessDto? Liveness = null);

public sealed record SessionTaskBindingDto(TaskDto Task, string Phase, string? WaitingReason);
public sealed record SessionCapabilitiesDto(IReadOnlyList<Perga.AgentKit.WorkerModelOption> Models,
    string? DefaultModel, string? DefaultReasoningEffort, IReadOnlyList<Perga.AgentKit.PermissionModeOption> PermissionModes,
    bool SupportsNativeSteer, bool SupportsSessionResume, bool SupportsCompact, bool SupportsRollback,
    int RollbackFloorTurnIndex = 0, bool RollbackStartsEmpty = true);
public sealed record PendingInteractionDto(string Id, string Kind, string SessionId, string? TurnId,
    string? ExecutionId, string Title, IReadOnlyList<ApprovalChoiceDto>? Options,
    IReadOnlyList<AskQuestionDto>? Questions, bool CanRespond, long CreatedAtMs, string? ToolName = null, JsonElement? Arguments = null);
