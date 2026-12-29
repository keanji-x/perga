namespace Perga.Kernel.Ports;

/// <summary>One receipt across queueing, dispatch and transcript handoff.</summary>
public sealed record SessionMessage(
    string Id, string SessionId, string AuthorId, string RequestKey, string RequestHash,
    string? TargetTurnId, string? TurnId, string Content, string Delivery, long CreatedAtMs, string Kind,
    string? DeliveredTurnId = null)
{
    public IReadOnlyList<Perga.Contracts.StoredImageAttachment> Attachments { get; init; } = [];
}

public interface ISessionMessageStore
{
    Task<SessionMessage?> FindAsync(string sessionId, string authorId, string requestKey, CancellationToken ct);
    Task<SessionMessage?> GetAsync(string sessionId, string messageId, CancellationToken ct);
    Task<SessionMessage?> NextAsync(string sessionId, CancellationToken ct);
    Task InsertAsync(SessionMessage message, CancellationToken ct);
    Task InsertWithMediaAsync(string trackId, SessionMessage message, IReadOnlyList<ImageMediaWrite> images, CancellationToken ct) =>
        images.Count == 0 ? InsertAsync(message, ct)
            : throw new NotSupportedException("This message store does not support image attachments.");
    Task<bool> TransitionAsync(SessionMessage message, string expected, CancellationToken ct);
    Task<string?> FindQueuedSteerAsync(SessionMessage message, string turnId, CancellationToken ct);
    Task<bool> ClaimQueuedSteerAsync(SessionMessage message, string turnId, CancellationToken ct);
    Task<(string Delivery, bool Appended)> SettleQueuedSteerAsync(SessionMessage message, string turnId, string outcome,
        IReadOnlyList<Perga.Contracts.SessionItemDto> items, CancellationToken ct);
    Task<bool> DeliverSteerAsync(SessionMessage message, IReadOnlyList<Perga.Contracts.SessionItemDto> items, CancellationToken ct);
    Task<IReadOnlyDictionary<string, int>> CountQueuedBySessionAsync(string trackId, CancellationToken ct);
    Task<IReadOnlyList<SessionMessage>> ListQueueAsync(string sessionId, CancellationToken ct);
    Task<IReadOnlyList<string>> ListHandoffsAsync(string sessionId, CancellationToken ct);
    Task<IReadOnlyList<(string TrackId, string SessionId)>> ListRecoverableQueuesAsync(CancellationToken ct);
}
