namespace Perga.Kernel.Ports;

/// <summary>One receipt across queueing, dispatch and transcript handoff.</summary>
public sealed record SessionMessage(
    string Id, string SessionId, string AuthorId, string RequestKey, string RequestHash,
    string? TargetTurnId, string? TurnId, string Content, string Delivery, long CreatedAtMs, string Kind,
    string? DeliveredTurnId = null)
{
    public SessionMessageAuthorDto? Author { get; init; }
    public ResourceCreationKey? TrackSend { get; init; }
    public IReadOnlyList<Perga.Contracts.StoredImageAttachment> Attachments { get; init; } = [];
}

public sealed record TrackSendReceipt(string RequestHash, string SessionId, string MessageId)
{
    public const string Operation = "track-send";
}

public sealed record SessionMessageSender(string TrackId, string TrackTitle, string? SessionTitle,
    string? LeadSessionId, string? TargetParentId);

public sealed record TaskQueueScope(string? ParentSessionId, IReadOnlySet<string> LeadMessageIds)
{
    public bool Allows(SessionMessage message) => message.AuthorId == SessionMessageAuthors.Owner ||
        message.AuthorId == ParentSessionId || LeadMessageIds.Contains(message.Id);
}

public interface ISessionMessageStore
{
    Task<int> CountConsecutivePeerMessagesAsync(string sessionId, int limit, CancellationToken ct);
    Task<TrackSendReceipt?> FindTrackSendReceiptAsync(string trackId, string authorId, string requestKey, CancellationToken ct);
    Task<SessionMessageSender?> FindSenderAsync(string authorId, string sessionId, CancellationToken ct);
    Task<SessionMessage?> FindAsync(string sessionId, string authorId, string requestKey, CancellationToken ct);
    Task<SessionMessage?> GetAsync(string sessionId, string messageId, CancellationToken ct);
    Task<SessionMessage?> NextAsync(string sessionId, CancellationToken ct, TaskQueueScope? scope = null);
    Task InsertAsync(SessionMessage message, CancellationToken ct);
    Task InsertWithMediaAsync(string trackId, SessionMessage message, IReadOnlyList<ImageMediaWrite> images,
        CancellationToken ct, Action? beforeWrite = null);
    Task<bool> TransitionAsync(SessionMessage message, string expected, CancellationToken ct);
    Task<string?> FindQueuedSteerAsync(SessionMessage message, string turnId, CancellationToken ct);
    Task<bool> ClaimQueuedSteerAsync(SessionMessage message, string turnId, CancellationToken ct, Action? beforeWrite);
    Task<(string Delivery, bool Appended)> SettleQueuedSteerAsync(SessionMessage message, string turnId, string outcome,
        IReadOnlyList<Perga.Contracts.SessionItemDto> items, CancellationToken ct);
    Task<bool> DeliverSteerAsync(SessionMessage message, IReadOnlyList<Perga.Contracts.SessionItemDto> items, CancellationToken ct);
    Task<IReadOnlyDictionary<string, int>> CountQueuedBySessionAsync(string trackId, CancellationToken ct);
    Task<IReadOnlyList<SessionMessage>> ListQueueAsync(string sessionId, CancellationToken ct);
    Task<IReadOnlyList<string>> ListHandoffsAsync(string sessionId, CancellationToken ct);
    Task<IReadOnlyList<(string TrackId, string SessionId)>> ListRecoverableQueuesAsync(CancellationToken ct);
}
