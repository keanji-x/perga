using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel;
using Perga.Kernel.Ports;

namespace Perga.Storage.Sqlite;

/// <summary>Queued messages and atomic steering claims, settlement and item insertion.</summary>
internal sealed class SessionMessagesRepository : ISessionMessageStore
{
    private readonly SqliteStoreContext _context;
    private readonly SessionRepository _sessionRepository;

    internal SessionMessagesRepository(SqliteStoreContext context, SessionRepository sessionRepository)
    {
        _context = context;
        _sessionRepository = sessionRepository;
    }

    private const string MessageColumns = """
        m.id AS Id, m.session_id AS SessionId, m.author_id AS AuthorId,
        m.request_key AS RequestKey, m.request_hash AS RequestHash, m.target_turn_id AS TargetTurnId,
        m.turn_id AS TurnId, m.content AS Content, m.delivery AS Delivery, m.created_at_ms AS CreatedAtMs,
        m.kind AS Kind, m.delivered_turn_id AS DeliveredTurnId, m.attachments_json AS AttachmentsJson
        """;
    private const string MessageSelect = $"SELECT {MessageColumns} FROM session_messages m";

    Task<SessionMessage?> ISessionMessageStore.FindAsync(string sessionId, string authorId, string requestKey, CancellationToken ct) =>
        ReadMessageAsync("WHERE session_id = @SessionId AND author_id = @AuthorId AND request_key = @RequestKey",
            new { SessionId = sessionId, AuthorId = authorId, RequestKey = requestKey }, ct);

    Task<SessionMessage?> ISessionMessageStore.GetAsync(string sessionId, string messageId, CancellationToken ct) =>
        ReadMessageAsync("WHERE session_id = @SessionId AND id = @Id",
            new { SessionId = sessionId, Id = messageId }, ct);

    Task<SessionMessage?> ISessionMessageStore.NextAsync(string sessionId, CancellationToken ct, TaskQueueScope? scope) =>
        ReadMessageAsync(SessionMessageSql.EligibleQueue + " LIMIT 1", SessionMessageSql.QueueParameters(sessionId, scope), ct);

    private async Task<SessionMessage?> ReadMessageAsync(string clause, object parameters, CancellationToken ct)
    {
        _context.EnsureInitialized();
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var row = await conn.QuerySingleOrDefaultAsync<MessageRow>(new CommandDefinition(
            MessageSelect + "\n" + clause, parameters, cancellationToken: ct)).ConfigureAwait(false);
        return row?.ToMessage();
    }

    public async Task<int> CountConsecutivePeerMessagesAsync(string sessionId, int limit, CancellationToken ct)
    {
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        // Worker launch records use the owner sentinel but are not human messages.
        var authors = await conn.QueryAsync<string>(new CommandDefinition("""
            SELECT author_id FROM session_messages
            WHERE session_id = @sessionId AND kind <> 'worker'
              AND delivery IN ('queued', 'dispatching', 'delivered', 'unknown')
              AND NOT (kind = 'steer' AND delivery = 'dispatching')
            ORDER BY ordinal DESC LIMIT @limit
            """, new { sessionId, limit }, cancellationToken: ct)).ConfigureAwait(false);
        return authors.TakeWhile(id => id != SessionMessageAuthors.Owner).Count();
    }

    public async Task<TrackSendReceipt?> FindTrackSendReceiptAsync(string trackId, string authorId, string requestKey, CancellationToken ct)
    {
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return await conn.QuerySingleOrDefaultAsync<TrackSendReceipt>(new CommandDefinition("""
            SELECT request_hash AS RequestHash, resource_id AS SessionId, first_input_id AS MessageId
            FROM creation_receipts
            WHERE author_id = @authorId AND operation = @Operation AND scope_id = @trackId AND request_key = @requestKey
            """, new { authorId, TrackSendReceipt.Operation, trackId, requestKey }, cancellationToken: ct)).ConfigureAwait(false);
    }

    public async Task<SessionMessageSender?> FindSenderAsync(string authorId, string sessionId, CancellationToken ct)
    {
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return await conn.QuerySingleOrDefaultAsync<SessionMessageSender>(new CommandDefinition("""
            SELECT t.id AS TrackId, t.title AS TrackTitle, sender.title AS SessionTitle,
                   t.lead_session_id AS LeadSessionId, target.parent_session_id AS TargetParentId
            FROM agent_sessions sender JOIN tracks t ON t.id = sender.track_id
            JOIN agent_sessions target ON target.id = @SessionId
            WHERE sender.id = @AuthorId
            """, new { AuthorId = authorId, SessionId = sessionId }, cancellationToken: ct)).ConfigureAwait(false);
    }

    Task ISessionMessageStore.InsertAsync(SessionMessage message, CancellationToken ct) =>
        InsertWithMediaAsync("", message, [], ct);

    public Task InsertWithMediaAsync(string trackId, SessionMessage message, IReadOnlyList<ImageMediaWrite> images,
        CancellationToken ct, Action? beforeWrite = null) =>
        _context.WriteWithMediaAsync(trackId, images, async (conn, tx, innerCt) =>
        {
            beforeWrite?.Invoke();
            return await SessionMessageSql.InsertSessionMessageAsync(conn, tx, message, innerCt).ConfigureAwait(false);
        }, ct);

    Task<bool> ISessionMessageStore.TransitionAsync(SessionMessage message, string expected, CancellationToken ct) =>
        _context.Writer.EnqueueAsync(async (conn, tx, innerCt) =>
            await SessionMessageSql.TransitionMessageAsync(conn, tx, message, expected, innerCt).ConfigureAwait(false), ct);

    async Task<string?> ISessionMessageStore.FindQueuedSteerAsync(SessionMessage message, string turnId, CancellationToken ct)
    {
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return await ReadQueuedSteerAsync(conn, null, message, turnId, ct).ConfigureAwait(false);
    }

    private static Task<string?> ReadQueuedSteerAsync(SqliteConnection conn, SqliteTransaction? tx,
        SessionMessage message, string turnId, CancellationToken ct) =>
        conn.ExecuteScalarAsync<string?>(new CommandDefinition("""
            SELECT a.delivery FROM session_message_steers a
            JOIN session_messages m ON m.ordinal = a.message_ordinal
            WHERE m.session_id = @SessionId AND m.id = @Id AND a.target_turn_id = @TurnId;
            """, new { message.SessionId, message.Id, TurnId = turnId }, tx, cancellationToken: ct));

    Task<bool> ISessionMessageStore.ClaimQueuedSteerAsync(SessionMessage message, string turnId, CancellationToken ct, Action? beforeWrite) =>
        _context.Writer.EnqueueAsync(async (conn, tx, innerCt) =>
        {
            beforeWrite?.Invoke();
            if (!await SessionMessageSql.TransitionMessageAsync(conn, tx, message with { Delivery = "dispatching" }, "queued", innerCt).ConfigureAwait(false))
                return false;
            SessionMessageSql.RequireOne(await conn.ExecuteAsync(new CommandDefinition("""
                INSERT INTO session_message_steers (message_ordinal, target_turn_id, delivery)
                SELECT ordinal, @TurnId, 'dispatching' FROM session_messages
                WHERE session_id = @SessionId AND id = @Id AND turn_id IS NULL;
                """, new { message.SessionId, message.Id, TurnId = turnId }, tx, cancellationToken: innerCt))
                .ConfigureAwait(false));
            return true;
        }, ct);

    Task<(string Delivery, bool Appended)> ISessionMessageStore.SettleQueuedSteerAsync(SessionMessage message, string turnId, string outcome,
        IReadOnlyList<SessionItemDto> items, CancellationToken ct) =>
        _context.Writer.EnqueueAsync(async (conn, tx, innerCt) =>
        {
            var previous = await ReadQueuedSteerAsync(conn, tx, message, turnId, innerCt).ConfigureAwait(false);
            if (previous != "dispatching") return (previous ?? "unknown", false);
            var delivery = outcome == "rejected" ? "queued" : outcome;
            var settled = message with { Delivery = delivery, DeliveredTurnId = delivery == "delivered" ? turnId : null };
            if (!await SessionMessageSql.TransitionMessageAsync(conn, tx, settled, "dispatching", innerCt).ConfigureAwait(false))
                throw new InvalidOperationException("The claimed steering attempt lost its message.");

            SessionMessageSql.RequireOne(await conn.ExecuteAsync(new CommandDefinition("""
                UPDATE session_message_steers SET delivery = @Outcome WHERE target_turn_id = @TurnId AND delivery = 'dispatching'
                AND message_ordinal = (SELECT ordinal FROM session_messages
                    WHERE session_id = @SessionId AND id = @Id);
                """, new { message.SessionId, message.Id, Outcome = outcome, TurnId = turnId },
                tx, cancellationToken: innerCt)).ConfigureAwait(false));
            if (items.Count != 0)
                await AppendSteeredItemsAsync(conn, tx, message, items, innerCt).ConfigureAwait(false);
            return (outcome, items.Count != 0);
        }, ct);

    Task<bool> ISessionMessageStore.DeliverSteerAsync(SessionMessage message, IReadOnlyList<SessionItemDto> items, CancellationToken ct) =>
        _context.Writer.EnqueueAsync(async (conn, tx, innerCt) =>
        {
            if (!await SessionMessageSql.TransitionMessageAsync(conn, tx, message, "dispatching", innerCt).ConfigureAwait(false)) return false;
            await AppendSteeredItemsAsync(conn, tx, message, items, innerCt).ConfigureAwait(false);
            return true;
        }, ct);

    private async Task AppendSteeredItemsAsync(SqliteConnection conn, SqliteTransaction tx, SessionMessage message,
        IReadOnlyList<SessionItemDto> items, CancellationToken ct)
    {
        var trackId = await conn.ExecuteScalarAsync<string>(new CommandDefinition(
            "SELECT track_id FROM agent_sessions WHERE id = @SessionId;", new { message.SessionId },
            tx, cancellationToken: ct)).ConfigureAwait(false);
        var ordinal = await SessionMessageSql.ReadMessageOrdinalAsync(conn, tx, message, ct).ConfigureAwait(false);
        await _sessionRepository.InsertSessionItemsAsync(conn, tx, trackId, items, ct, ordinal).ConfigureAwait(false);
    }

    private const string Queued = "m.turn_id IS NULL AND m.kind IN ('queue', 'steer') AND m.delivery IN ('queued', 'dispatching', 'unknown')";

    async Task<IReadOnlyDictionary<string, int>> ISessionMessageStore.CountQueuedBySessionAsync(string trackId, CancellationToken ct)
    {
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var rows = await conn.QueryAsync<(string SessionId, int Count)>(new CommandDefinition($"""
            SELECT session_id, COUNT(*) FROM session_messages m
            WHERE session_id IN (SELECT id FROM agent_sessions WHERE track_id = @TrackId) AND {Queued}
            GROUP BY session_id;
            """, new { TrackId = trackId }, cancellationToken: ct)).ConfigureAwait(false);
        return rows.ToDictionary(row => row.SessionId, row => row.Count);
    }

    async Task<IReadOnlyList<SessionMessage>> ISessionMessageStore.ListQueueAsync(string sessionId, CancellationToken ct)
    {
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var rows = await conn.QueryAsync<MessageRow>(new CommandDefinition($"""
            SELECT {MessageColumns},
                   CASE WHEN m.author_id <> @OwnerAuthor THEN m.author_id END AS AuthorSessionId,
                   sender.track_id AS AuthorTrackId, sender.title AS AuthorSessionTitle,
                   sender_track.title AS AuthorTrackTitle, sender.id = sender_track.lead_session_id AS AuthorIsLead
            FROM session_messages m
            LEFT JOIN agent_sessions sender ON sender.id = m.author_id
            LEFT JOIN tracks sender_track ON sender_track.id = sender.track_id
            WHERE m.session_id = @SessionId AND {Queued}
            ORDER BY m.ordinal;
            """, new { SessionId = sessionId, OwnerAuthor = SessionMessageAuthors.Owner }, cancellationToken: ct)).ConfigureAwait(false);
        return rows.Select(row => row.ToMessage()).ToArray();
    }

    private sealed class MessageRow
    {
        public required string Id { get; init; }
        public required string SessionId { get; init; }
        public required string AuthorId { get; init; }
        public required string RequestKey { get; init; }
        public required string RequestHash { get; init; }
        public string? TargetTurnId { get; init; }
        public string? TurnId { get; init; }
        public required string Content { get; init; }
        public required string Delivery { get; init; }
        public long CreatedAtMs { get; init; }
        public required string Kind { get; init; }
        public string? DeliveredTurnId { get; init; }
        public string? AttachmentsJson { get; init; }
        public string? AuthorSessionId { get; init; }
        public string? AuthorTrackId { get; init; }
        public string? AuthorSessionTitle { get; init; }
        public string? AuthorTrackTitle { get; init; }
        public bool AuthorIsLead { get; init; }

        public SessionMessage ToMessage() => new(Id, SessionId, AuthorId, RequestKey, RequestHash, TargetTurnId,
            TurnId, Content, Delivery, CreatedAtMs, Kind, DeliveredTurnId)
        {
            Attachments = TrackMediaStore.Deserialize(AttachmentsJson),
            Author = AuthorSessionId is null ? null : new(AuthorSessionId, AuthorTrackId, AuthorSessionTitle, AuthorTrackTitle, AuthorIsLead)
        };
    }

    async Task<IReadOnlyList<string>> ISessionMessageStore.ListHandoffsAsync(string sessionId, CancellationToken ct)
    {
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var rows = await conn.QueryAsync<string>(new CommandDefinition("""
            SELECT id FROM session_messages WHERE session_id = @SessionId AND kind IN ('queue', 'steer')
              AND (turn_id IS NOT NULL OR delivered_turn_id IS NOT NULL) ORDER BY ordinal DESC LIMIT 128;
            """, new { SessionId = sessionId }, cancellationToken: ct)).ConfigureAwait(false);
        return rows.AsList();
    }

    async Task<IReadOnlyList<(string TrackId, string SessionId)>> ISessionMessageStore.ListRecoverableQueuesAsync(CancellationToken ct)
    {
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var rows = await conn.QueryAsync<(string, string)>(new CommandDefinition("""
            SELECT DISTINCT s.track_id, s.id FROM session_messages m
            JOIN agent_sessions s ON s.id = m.session_id JOIN tracks t ON t.id = s.track_id
            WHERE m.delivery = 'queued' AND m.turn_id IS NULL AND t.closed_at_ms IS NULL AND s.archived_at_ms IS NULL
              AND NOT EXISTS (SELECT 1 FROM tasks tk WHERE tk.session_id = s.id AND tk.owns_session = 1 AND LOWER(tk.status) IN ('pending', 'running', 'verifying'));
            """, cancellationToken: ct)).ConfigureAwait(false);
        return rows.AsList();
    }
}
