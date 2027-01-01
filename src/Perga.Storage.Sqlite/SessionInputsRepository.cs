using System.Text.Json;
using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Kernel.Events;

namespace Perga.Storage.Sqlite;

/// <summary>Durable input admission, delivery transitions and restart recovery.</summary>
internal sealed class SessionInputsRepository
{
    private readonly SqliteStoreContext _context;
    private readonly SessionRepository _sessionRepository;
    private readonly TrackReadRepository _trackReadRepository;

    internal SessionInputsRepository(SqliteStoreContext context, SessionRepository sessionRepository, TrackReadRepository trackReadRepository)
    {
        _context = context;
        _sessionRepository = sessionRepository;
        _trackReadRepository = trackReadRepository;
    }

    internal const string OwnerAuthor = SessionMessageAuthors.Owner;

    private const string InputSelect = """
        SELECT i.id AS InputId, i.turn_id AS TurnId, i.session_id AS SessionId,
               CASE WHEN i.delivery = 'queued' THEN 'accepted' ELSE i.delivery END AS DeliveryState, i.resolved_at_ms AS ResolvedAtMs, t.status AS TurnStatus,
               i.request_hash AS RequestHash, i.content AS Content, i.attachments_json AS AttachmentsJson, i.author_id AS AuthorId, t.turn_index AS TurnIndex, t.source_excerpt AS SourceExcerpt,
               i.kind IN ('queue', 'steer') AS IsQueuedFollowUp,
               t.epoch AS Epoch, t.provider AS Provider, t.model AS Model, t.reasoning_effort AS ReasoningEffort, s.track_id AS TrackId,
               track.area_id AS AreaId, t.started_at_ms AS StartedAtMs,
               (SELECT id FROM session_items WHERE message_ordinal = i.ordinal) AS UserItemId
        FROM session_messages i
        JOIN session_turns t ON t.session_id = i.session_id AND t.id = i.turn_id
        JOIN agent_sessions s ON s.id = i.session_id
        JOIN tracks track ON track.id = s.track_id
        """;

    private const string WholeQueuedBatch = """
        t.status = 'queued' AND t.started_at_ms IS NULL AND t.completed_at_ms IS NULL AND t.provider_turn_ref IS NULL
        AND NOT EXISTS (SELECT 1 FROM session_messages member WHERE member.turn_id = t.id
                        AND (member.delivery <> 'queued' OR member.session_id <> t.session_id
                             OR member.delivered_turn_id IS NOT NULL OR member.resolved_at_ms IS NOT NULL))
        """;

    public async Task<bool> HasSessionTurnAsync(string sessionId, string turnId, CancellationToken ct)
    {
        _context.EnsureInitialized();
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return await conn.ExecuteScalarAsync<bool>(new CommandDefinition(
            "SELECT EXISTS(SELECT 1 FROM session_turns WHERE session_id = @SessionId AND id = @TurnId);",
            new { SessionId = sessionId, TurnId = turnId }, cancellationToken: ct)).ConfigureAwait(false);
    }

    public async Task<int> GetLastTurnIndexAsync(string sessionId, CancellationToken ct)
    {
        _context.EnsureInitialized();
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return await ReadLastTurnIndexAsync(conn, null, sessionId, ct).ConfigureAwait(false);
    }

    private static Task<int> ReadLastTurnIndexAsync(SqliteConnection conn, SqliteTransaction? tx, string sessionId, CancellationToken ct) =>
        conn.ExecuteScalarAsync<int>(new CommandDefinition(
            "SELECT COALESCE(MAX(turn_index), 0) FROM session_turns WHERE session_id = @SessionId;",
            new { SessionId = sessionId }, tx, cancellationToken: ct));

    public Task<PersistedSessionInput?> FindByKeyAsync(string sessionId, string key, CancellationToken ct) =>
        FindInputAsync("WHERE i.session_id = @SessionId AND i.author_id = @Author AND i.request_key = @Key AND i.kind = 'input'",
            new { SessionId = sessionId, Author = OwnerAuthor, Key = key }, ct);

    public Task<PersistedSessionInput?> FindByIdAsync(string sessionId, string inputId, CancellationToken ct) =>
        FindInputAsync("WHERE i.session_id = @SessionId AND i.id = @InputId",
            new { SessionId = sessionId, Author = OwnerAuthor, InputId = inputId }, ct);

    public Task<PersistedSessionInput?> FindUnresolvedAsync(string sessionId, CancellationToken ct) =>
        FindInputAsync("""
            WHERE i.session_id = @SessionId AND i.resolved_at_ms IS NULL
              AND t.status = 'unknown' ORDER BY t.turn_index DESC, i.ordinal ASC LIMIT 1
            """, new { SessionId = sessionId, Author = OwnerAuthor }, ct);

    public async Task<IReadOnlyList<PersistedSessionInput>> ListAcceptedTrackInputsAsync(string trackId, CancellationToken ct)
    {
        _context.EnsureInitialized();
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var rows = await conn.QueryAsync<InputRow>(new CommandDefinition(
            InputSelect + $"""

            WHERE s.track_id = @TrackId AND i.delivery = 'queued' AND t.epoch = s.epoch
              AND {WholeQueuedBatch}
            ORDER BY i.ordinal;
            """,
            new { TrackId = trackId }, cancellationToken: ct)).ConfigureAwait(false);
        return GroupInputs(rows).Select(g => CombineInput(g)).ToArray();
    }

    private async Task<PersistedSessionInput?> FindInputAsync(string filter, object parameters, CancellationToken ct)
    {
        _context.EnsureInitialized();
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var row = await conn.QuerySingleOrDefaultAsync<InputRow>(
            new CommandDefinition(InputSelect + "\n" + filter, parameters, cancellationToken: ct)).ConfigureAwait(false);
        return row?.ToInput();
    }

    public async Task<StoredSessionCreation?> FindCreationAsync(SessionCreateIntent intent, CancellationToken ct)
    {
        _context.EnsureInitialized();
        await using var conn = await _context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var receipt = await conn.QuerySingleOrDefaultAsync<CreationRow>(new CommandDefinition(
            """
            SELECT resource_id AS ResourceId, request_hash AS RequestHash, first_input_id AS FirstInputId
            FROM creation_receipts
            WHERE author_id = @Author AND operation = 'session-create' AND scope_id = @TrackId AND request_key = @Key;
            """, new { Author = intent.AuthorId, intent.TrackId, intent.Key }, cancellationToken: ct)).ConfigureAwait(false);
        if (receipt is null) return null;
        var snapshot = await _trackReadRepository.LoadTrackAggregateAsync(intent.TrackId, ct).ConfigureAwait(false);
        var session = snapshot?.Sessions.FirstOrDefault(candidate => candidate.Id == receipt.ResourceId);
        var input = session is not null && receipt.FirstInputId is { } id
            ? await FindByIdAsync(session.Id, id, ct).ConfigureAwait(false)
            : null;
        return new StoredSessionCreation(receipt.RequestHash, session, input);
    }

    public Task<PersistedSessionInput> AcceptAsync(
        AgentSessionDto session, SessionInputRequest request, EventEnvelopeDto sessionEvent, CancellationToken ct, Action? beforeWrite = null) =>
        _context.WriteWithMediaAsync(session.TrackId, request.MediaWrites, async (conn, tx, innerCt) =>
        {
            beforeWrite?.Invoke();
            if (!await ReserveInputSlotAsync(conn, tx, session, innerCt).ConfigureAwait(false))
                throw Perga.Kernel.KernelException.Conflict("The session already has an active or unresolved turn.");
            var input = await InsertInputAsync(conn, tx, session, request, innerCt).ConfigureAwait(false);
            await EventRepository.InsertEventInternalAsync(conn, tx, sessionEvent, innerCt).ConfigureAwait(false);
            return input;
        }, ct);

    public Task<PersistedSessionInput?> PromoteQueuedBatchAsync(AgentSessionDto session, SessionMessage message,
        EventEnvelopeDto sessionEvent, CancellationToken ct, TaskQueueScope? scope = null) =>
        _context.Writer.EnqueueAsync<PersistedSessionInput?>(async (conn, tx, innerCt) =>
        {
            var messages = (await conn.QueryAsync<QueuedInputRow>(new CommandDefinition($"""
                SELECT ordinal AS Ordinal, id AS Id, content AS Content, attachments_json AS AttachmentsJson, author_id AS AuthorId
                FROM session_messages {SessionMessageSql.EligibleQueue}
                """, SessionMessageSql.QueueParameters(session.Id, scope), tx, cancellationToken: innerCt)).ConfigureAwait(false)).AsList();
            if (messages.Count == 0 || messages[0].Id != message.Id ||
                !await ReserveInputSlotAsync(conn, tx, session, innerCt).ConfigureAwait(false))
                return null;
            var (turnId, turnIndex) = await CreateInputTurnAsync(conn, tx, session, innerCt).ConfigureAwait(false);
            long primaryItemId = 0;
            var attachments = new List<StoredImageAttachment>();
            var prompts = new List<string>();
            var ownerPrompts = new List<string>();
            foreach (var next in messages)
            {
                if (next.AuthorId != messages[0].AuthorId) break;
                var images = TrackMediaStore.Deserialize(next.AttachmentsJson);
                if (prompts.Count > 0 && (attachments.Count > 0 || images.Count > 0)) break;
                attachments.AddRange(images);
                prompts.Add(next.Content);
                if (next.AuthorId == OwnerAuthor) ownerPrompts.Add(next.Content);
                SessionMessageSql.RequireOne(await conn.ExecuteAsync(new CommandDefinition("""
                    UPDATE session_messages SET turn_id=@TurnId WHERE ordinal=@Ordinal AND session_id=@SessionId
                        AND turn_id IS NULL AND delivery='queued';
                    """, new { next.Ordinal, SessionId = session.Id, TurnId = turnId },
                    tx, cancellationToken: innerCt)).ConfigureAwait(false));
                var itemId = await conn.ExecuteScalarAsync<long>(new CommandDefinition("""
                    INSERT INTO session_items(session_id,turn_id,kind,payload_json,created_at_ms,message_ordinal)
                    VALUES(@SessionId,@TurnId,'user','{}',@Now,@Ordinal) RETURNING id;
                    """, new { SessionId = session.Id, TurnId = turnId, Now = session.UpdatedAtMs, next.Ordinal },
                    tx, cancellationToken: innerCt)).ConfigureAwait(false);
                if (next.Id == message.Id) primaryItemId = itemId;
            }
            var input = new PersistedSessionInput(new(message.Id, turnId, session.Id, "accepted", "queued", null),
                message.RequestHash, CombineContent(prompts), turnIndex, session.Epoch,
                session.Provider, session.Model, session.ReasoningEffort, true, primaryItemId,
                OwnerContent: JoinOwnerContent(ownerPrompts))
            { AuthorId = messages[0].AuthorId, Attachments = attachments.Count == 0 ? [] : attachments.ToArray() };
            await EventRepository.InsertEventInternalAsync(conn, tx, sessionEvent, innerCt).ConfigureAwait(false);
            return input;
        }, ct);

    private static async Task<bool> ReserveInputSlotAsync(SqliteConnection conn, SqliteTransaction tx,
        AgentSessionDto session, CancellationToken ct) =>
        await conn.ExecuteAsync(new CommandDefinition("""
            UPDATE agent_sessions SET status = 'queued', updated_at_ms = @UpdatedAtMs
            WHERE id = @Id AND status NOT IN ('queued', 'running', 'unknown');
            """, new { session.Id, session.UpdatedAtMs }, tx, cancellationToken: ct)).ConfigureAwait(false) == 1;

    public Task<PersistedSessionInput?> CreateAsync(
        SessionCreateIntent intent, AgentSessionDto session, SessionInputRequest? firstInput,
        EventEnvelopeDto sessionEvent, CancellationToken ct) =>
        _context.WriteWithMediaAsync(session.TrackId, firstInput?.MediaWrites ?? [], async (conn, tx, innerCt) =>
        {
            await SessionRepository.UpsertSessionInternalAsync(conn, tx, session, innerCt).ConfigureAwait(false);
            var input = firstInput is null ? null
                : await InsertInputAsync(conn, tx, session, firstInput, innerCt).ConfigureAwait(false);
            await conn.ExecuteAsync(new CommandDefinition(
                """
                INSERT INTO creation_receipts (author_id, operation, scope_id, request_key, request_hash,
                                               resource_id, first_input_id, created_at_ms)
                VALUES (@Author, 'session-create', @TrackId, @Key, @Hash, @Id, @InputId, @CreatedAtMs);
                """, new { Author = intent.AuthorId, intent.TrackId, intent.Key, intent.Hash, session.Id,
                    InputId = input?.Receipt.InputId, session.CreatedAtMs }, tx, cancellationToken: innerCt)).ConfigureAwait(false);
            await EventRepository.InsertEventInternalAsync(conn, tx, sessionEvent, innerCt).ConfigureAwait(false);
            return input;
        }, ct);

    private static async Task<(string TurnId, int TurnIndex)> CreateInputTurnAsync(
        SqliteConnection conn, SqliteTransaction tx, AgentSessionDto session, CancellationToken ct, string? sourceExcerpt = null)
    {
        var turnIndex = checked(await ReadLastTurnIndexAsync(conn, tx, session.Id, ct).ConfigureAwait(false) + 1);
        var turnId = $"trn_{turnIndex:D6}_{Guid.NewGuid():N}";
        await conn.ExecuteAsync(new CommandDefinition(
            """
            INSERT INTO session_turns (id, session_id, turn_index, epoch, trigger_kind, status, accepted_at_ms, provider, model, reasoning_effort, source_excerpt)
            VALUES (@TurnId, @SessionId, @TurnIndex, @Epoch, 'user', 'queued', @Now, @Provider, @Model, @ReasoningEffort, @SourceExcerpt);
            """, new { TurnId = turnId, SessionId = session.Id, TurnIndex = turnIndex,
                session.Epoch, Now = session.UpdatedAtMs, session.Provider, session.Model, session.ReasoningEffort, SourceExcerpt = sourceExcerpt }, tx, cancellationToken: ct)).ConfigureAwait(false);

        return (turnId, turnIndex);
    }

    internal static async Task<PersistedSessionInput> InsertInputAsync(
        SqliteConnection conn, SqliteTransaction tx, AgentSessionDto session, SessionInputRequest request, CancellationToken ct)
    {
        var message = new SessionMessage($"inp_{Guid.NewGuid():N}", session.Id, request.AuthorId, request.Key, request.Hash,
            null, null, request.Content, "queued", session.UpdatedAtMs, "input")
        { TrackSend = request.TrackSend, Attachments = request.MediaWrites.Select(write => write.Attachment).ToArray() };
        var (turnId, turnIndex) = await CreateInputTurnAsync(conn, tx, session, ct, request.SourceExcerpt).ConfigureAwait(false);
        var ordinal = await SessionMessageSql.InsertSessionMessageAsync(conn, tx, message with { TurnId = turnId }, ct).ConfigureAwait(false);

        var userItemId = await conn.ExecuteScalarAsync<long>(new CommandDefinition("""
            INSERT INTO session_items (session_id, turn_id, kind, payload_json, created_at_ms, message_ordinal)
            VALUES (@SessionId, @TurnId, 'user', '{}', @Now, @Ordinal) RETURNING id;
            """, new { SessionId = session.Id, TurnId = turnId, Now = session.UpdatedAtMs, Ordinal = ordinal },
            tx, cancellationToken: ct)).ConfigureAwait(false);

        return new PersistedSessionInput(new(message.Id, turnId, session.Id, "accepted", "queued", null),
            message.RequestHash, message.Content, turnIndex, session.Epoch, session.Provider, session.Model, session.ReasoningEffort, false, userItemId, request.SourceExcerpt,
            request.AuthorId == OwnerAuthor ? request.Content : null)
        { AuthorId = request.AuthorId, Attachments = message.Attachments };
    }

    public Task<bool> ClaimAsync(
        PersistedSessionInput input, AgentSessionDto session, EventEnvelopeDto sessionEvent, CancellationToken ct) =>
        _context.Writer.EnqueueAsync(async (conn, tx, innerCt) =>
        {
            var updated = await conn.ExecuteAsync(new CommandDefinition(
                $"""
                WITH claimable(id) AS MATERIALIZED (
                    SELECT t.id FROM session_turns t
                    WHERE t.id = @TurnId AND t.session_id = @Id AND {WholeQueuedBatch}
                )
                UPDATE session_messages SET delivery = 'dispatching'
                WHERE turn_id IN (SELECT id FROM claimable) AND delivery = 'queued';
                """, new { input.Receipt.TurnId, session.Id }, tx, cancellationToken: innerCt)).ConfigureAwait(false);
            if (updated == 0) return false;
            RequireSome(updated);
            SessionMessageSql.RequireOne(await conn.ExecuteAsync(new CommandDefinition(
                "UPDATE session_turns SET status = 'running', started_at_ms = @Now WHERE id = @TurnId AND status = 'queued';",
                new { input.Receipt.TurnId, Now = session.UpdatedAtMs }, tx, cancellationToken: innerCt)).ConfigureAwait(false));
            await SessionRepository.UpsertSessionInternalAsync(conn, tx, session, innerCt).ConfigureAwait(false);
            await EventRepository.InsertEventInternalAsync(conn, tx, sessionEvent, innerCt).ConfigureAwait(false);
            return true;
        }, ct);

    public Task MarkDeliveredAsync(PersistedSessionInput input, string? nativeThreadId, string? providerTurnId, CancellationToken ct) =>
        _context.Writer.EnqueueAsync(async (conn, tx, innerCt) =>
        {
            RequireSome(await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE session_messages SET delivery = 'delivered', delivered_turn_id = turn_id
                WHERE turn_id = @TurnId AND delivery IN ('dispatching', 'delivered');
                """, new { input.Receipt.TurnId }, tx, cancellationToken: innerCt)).ConfigureAwait(false));
            if (nativeThreadId is not null)
                await SessionRepository.AdvanceRollbackFloorAsync(conn, tx, input.Receipt.SessionId, nativeThreadId, innerCt).ConfigureAwait(false);
            await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE agent_sessions SET native_thread_id = COALESCE(@Thread, native_thread_id) WHERE id = @SessionId;
                UPDATE session_turns SET provider_turn_ref = COALESCE(@ProviderTurn, provider_turn_ref) WHERE id = @TurnId;
                """, new { input.Receipt.SessionId, input.Receipt.TurnId, Thread = nativeThreadId,
                    ProviderTurn = providerTurnId }, tx, cancellationToken: innerCt)).ConfigureAwait(false);
        }, ct);

    public Task SettleAsync(
        PersistedSessionInput input, string delivery, SessionTurnDto turn, IReadOnlyList<SessionItemDto> items,
        AgentSessionDto session, IReadOnlyList<EventEnvelopeDto> events, CancellationToken ct) =>
        _context.Writer.EnqueueAsync(async (conn, tx, innerCt) =>
        {
            RequireSome(await conn.ExecuteAsync(new CommandDefinition(
                "UPDATE session_messages SET delivery = @Delivery WHERE turn_id = @TurnId AND delivery IN ('dispatching', 'delivered');",
                new { Delivery = delivery, input.Receipt.TurnId }, tx, cancellationToken: innerCt)).ConfigureAwait(false));
            SessionMessageSql.RequireOne(await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE session_turns SET status = @Status, usage_json = @UsageJson, error_text = @ErrorText,
                    completed_at_ms = @CompletedAtMs, fork_anchor = @ForkAnchor WHERE id = @Id AND status = 'running';
                """, new { turn.Id, turn.Status, UsageJson = SqliteJsonUpcaster.SerializeNullableElement(turn.Usage),
                    turn.ErrorText, turn.CompletedAtMs, turn.ForkAnchor }, tx, cancellationToken: innerCt)).ConfigureAwait(false));
            await _sessionRepository.InsertSessionItemsAsync(conn, tx, session.TrackId, items, innerCt).ConfigureAwait(false);
            await SessionRepository.UpsertSessionInternalAsync(conn, tx, session, innerCt).ConfigureAwait(false);
            foreach (var evt in events)
                await EventRepository.InsertEventInternalAsync(conn, tx, evt, innerCt).ConfigureAwait(false);
        }, ct);

    public Task ResolveAsync(
        PersistedSessionInput input, AgentSessionDto session, EventEnvelopeDto sessionEvent, CancellationToken ct) =>
        _context.Writer.EnqueueAsync(async (conn, tx, innerCt) =>
        {
            await MarkSessionInputResolvedAsync(conn, tx, input, session.UpdatedAtMs, innerCt).ConfigureAwait(false);
            await SessionRepository.UpsertSessionInternalAsync(conn, tx, session, innerCt).ConfigureAwait(false);
            await EventRepository.InsertEventInternalAsync(conn, tx, sessionEvent, innerCt).ConfigureAwait(false);
        }, ct);

    internal static async Task MarkSessionInputResolvedAsync(SqliteConnection conn, SqliteTransaction tx,
        PersistedSessionInput input, long now, CancellationToken ct)
    {
        RequireSome(await conn.ExecuteAsync(new CommandDefinition(
            """
            UPDATE session_messages SET resolved_at_ms = @Now
            WHERE turn_id = @TurnId AND resolved_at_ms IS NULL
              AND EXISTS (SELECT 1 FROM session_turns WHERE id = turn_id AND status = 'unknown');
            """, new { input.Receipt.TurnId, Now = now }, tx, cancellationToken: ct)).ConfigureAwait(false));
    }

    public Task<IReadOnlyList<(string TrackId, PersistedSessionInput Input)>> RecoverSessionInputsAsync(CancellationToken ct) =>
        _context.Writer.EnqueueAsync<IReadOnlyList<(string, PersistedSessionInput)>>(async (conn, tx, innerCt) =>
        {
            var now = _context.TimeProvider.GetUtcNow().ToUnixTimeMilliseconds();
            var interrupted = await conn.QueryAsync<InputRow>(new CommandDefinition(
                InputSelect + "\nWHERE t.status = 'running' ORDER BY i.ordinal;", transaction: tx, cancellationToken: innerCt)).ConfigureAwait(false);
            await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE agent_sessions SET status = 'unknown', unknown_reason = 'host_restarted',
                    unknown_turn_id = (SELECT id FROM session_turns WHERE session_id = agent_sessions.id ORDER BY turn_index DESC LIMIT 1), updated_at_ms = @Now
                WHERE id IN (
                    SELECT i.session_id FROM session_messages i JOIN session_turns t ON t.id = i.turn_id
                    WHERE t.status = 'running');
                UPDATE session_turns SET status = 'unknown', error_text = 'Host stopped during dispatch.'
                WHERE status = 'running' AND id IN (SELECT turn_id FROM session_messages WHERE turn_id IS NOT NULL);
                UPDATE session_messages SET delivery = 'unknown' WHERE delivery = 'dispatching';
                UPDATE session_message_steers SET delivery = 'unknown' WHERE delivery = 'dispatching';
                """, new { Now = now }, tx, cancellationToken: innerCt)).ConfigureAwait(false);

            foreach (var row in GroupInputs(interrupted).Select(g => g.First()))
            {
                var turn = new SessionTurnDto(row.TurnId, row.SessionId, row.TurnIndex, row.Epoch,
                    "user", JsonSerializer.SerializeToElement(new { }), "unknown", null,
                    "Host stopped during dispatch.", row.StartedAtMs, null);
                var payload = JsonSerializer.SerializeToElement(turn, JsonSerializerOptions.Web);
                await EventRepository.InsertEventInternalAsync(conn, tx,
                    new(null, row.AreaId, row.TrackId, KernelEventKinds.TurnCompleted, payload, now), innerCt)
                    .ConfigureAwait(false);
            }

            // Older task settlement could interrupt an unclaimed user's promoted turn without updating the turn.
            await conn.ExecuteAsync(new CommandDefinition("""
                UPDATE session_messages SET delivery = 'queued'
                WHERE delivery = 'interrupted' AND turn_id IN (
                    SELECT t.id FROM session_turns t
                    JOIN agent_sessions s ON s.id = t.session_id
                    JOIN tracks tr ON tr.id = s.track_id
                    WHERE t.status = 'queued' AND t.started_at_ms IS NULL AND t.completed_at_ms IS NULL
                      AND t.provider_turn_ref IS NULL AND t.trigger_kind = 'user'
                      AND tr.closed_at_ms IS NULL AND s.archived_at_ms IS NULL AND s.status = 'queued' AND t.epoch = s.epoch
                      AND NOT EXISTS (
                          SELECT 1 FROM session_turns other WHERE other.session_id = s.id AND other.id <> t.id
                            AND (LOWER(other.status) IN ('queued', 'running', 'verifying')
                                 OR (LOWER(other.status) = 'unknown' AND other.epoch >= s.epoch
                                     AND (s.unknown_turn_id = other.id
                                          OR EXISTS (SELECT 1 FROM session_messages um
                                                     WHERE um.session_id = s.id AND um.turn_id = other.id
                                                       AND um.resolved_at_ms IS NULL)
                                          OR (other.trigger_kind = 'user'
                                              AND NOT EXISTS (SELECT 1 FROM session_messages um
                                                              WHERE um.session_id = s.id AND um.turn_id = other.id))))
                                 OR other.turn_index > t.turn_index)
                      )
                      AND NOT EXISTS (SELECT 1 FROM tasks tk WHERE tk.session_id = s.id AND tk.owns_session = 1)
                      AND EXISTS (SELECT 1 FROM session_messages m WHERE m.turn_id = t.id AND m.delivery = 'interrupted')
                      AND NOT EXISTS (
                          SELECT 1 FROM session_messages m WHERE m.turn_id = t.id
                            AND (m.session_id <> t.session_id OR m.delivery NOT IN ('queued', 'interrupted')
                                 OR m.delivered_turn_id IS NOT NULL OR m.resolved_at_ms IS NOT NULL
                                 OR m.kind NOT IN ('input', 'queue', 'steer')
                                 OR EXISTS (
                                     SELECT 1 FROM session_message_steers st WHERE st.message_ordinal = m.ordinal
                                       AND st.delivery IN ('dispatching', 'delivered', 'unknown')
                                 ))
                      )
                );
                """, transaction: tx, cancellationToken: innerCt)).ConfigureAwait(false);

            var queued = await conn.QueryAsync<InputRow>(new CommandDefinition(
                InputSelect + $"""

                WHERE i.delivery = 'queued' AND s.archived_at_ms IS NULL
                  AND NOT EXISTS (SELECT 1 FROM tasks tk WHERE tk.session_id = s.id AND tk.owns_session = 1
                                    AND LOWER(tk.status) IN ('pending', 'running', 'verifying'))
                  AND {WholeQueuedBatch}
                ORDER BY i.ordinal;
                """,
                transaction: tx, cancellationToken: innerCt)).ConfigureAwait(false);
            return GroupInputs(queued).Select(g => (g.First().TrackId, CombineInput(g))).ToArray();
        }, ct);

    private static IEnumerable<IGrouping<string, InputRow>> GroupInputs(IEnumerable<InputRow> rows) => rows.GroupBy(r => r.TurnId);

    private static PersistedSessionInput CombineInput(IEnumerable<InputRow> rows)
    {
        var batch = rows.ToArray();
        return batch[0].ToInput() with
        {
            Content = CombineContent(batch.Select(row => row.Content)),
            OwnerContent = JoinOwnerContent(batch.Where(r => r.AuthorId == OwnerAuthor).Select(r => r.Content)),
            Attachments = batch.SelectMany(row => TrackMediaStore.Deserialize(row.AttachmentsJson)).ToArray()
        };
    }

    private static string CombineContent(IEnumerable<string> prompts) =>
        string.Join("\n\n", prompts.Where(prompt => prompt.Length > 0));

    private static string? JoinOwnerContent(IEnumerable<string> contents)
    {
        var result = string.Join("\n\n", contents.Where(content => content.Length > 0));
        return result.Length == 0 ? null : result;
    }

    private sealed record QueuedInputRow(long Ordinal, string Id, string Content, string? AttachmentsJson, string AuthorId);

    private static void RequireSome(int updated)
    {
        if (updated < 1) throw new InvalidOperationException("The persisted session input changed unexpectedly.");
    }

    private sealed record CreationRow(string ResourceId, string RequestHash, string? FirstInputId);

    private sealed class InputRow
    {
        public string InputId { get; init; } = "";
        public string TurnId { get; init; } = "";
        public string SessionId { get; init; } = "";
        public string TrackId { get; init; } = "";
        public string AreaId { get; init; } = "";
        public long? StartedAtMs { get; init; }
        public long? UserItemId { get; init; }
        public string DeliveryState { get; init; } = "";
        public string TurnStatus { get; init; } = "";
        public long? ResolvedAtMs { get; init; }
        public string RequestHash { get; init; } = "";
        public string Content { get; init; } = "";
        public string AuthorId { get; init; } = "";
        public string? SourceExcerpt { get; init; }
        public string? AttachmentsJson { get; init; }
        public bool IsQueuedFollowUp { get; init; }
        public int TurnIndex { get; init; }
        public int Epoch { get; init; }
        public string Provider { get; init; } = "";
        public string? Model { get; init; }
        public string? ReasoningEffort { get; init; }

        public PersistedSessionInput ToInput() => new(
            new(InputId, TurnId, SessionId, DeliveryState, TurnStatus, ResolvedAtMs),
            RequestHash, Content, TurnIndex, Epoch, Provider, Model, ReasoningEffort, IsQueuedFollowUp, UserItemId, SourceExcerpt,
            AuthorId == OwnerAuthor ? Content : null)
        { AuthorId = AuthorId, Attachments = TrackMediaStore.Deserialize(AttachmentsJson) };
    }
}
