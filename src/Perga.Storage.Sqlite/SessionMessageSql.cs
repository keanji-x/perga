using System.Text.Json;
using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Kernel.Ports;

namespace Perga.Storage.Sqlite;

/// <summary>Message SQL primitives shared by input admission, turn recording and queue delivery.
/// Each operation uses the caller's transaction; this class never enqueues work.</summary>
internal static class SessionMessageSql
{
    // Selection and transactional promotion must see the same ordered subset of the queue.
    internal const string EligibleQueue = """
        WHERE session_id = @SessionId AND delivery = 'queued' AND turn_id IS NULL AND kind IN ('queue', 'steer')
          AND (@Unrestricted OR author_id IN (@Owner, @Parent) OR id IN (SELECT value FROM json_each(@LeadIds)))
        ORDER BY ordinal
        """;

    internal static object QueueParameters(string sessionId, TaskQueueScope? scope) => new
    {
        SessionId = sessionId, Unrestricted = scope is null, SessionMessageAuthors.Owner,
        Parent = scope?.ParentSessionId, LeadIds = scope is null ? null : JsonSerializer.Serialize(scope.LeadMessageIds)
    };

    internal static async Task<(bool QueueChanged, bool SessionConverged)> InterruptUnstartedOwnedSessionWorkAsync(
        SqliteConnection conn, SqliteTransaction tx, string sessionId, long nowMs, CancellationToken ct)
    {
        var interruptedTurnIds = (await conn.QueryAsync<string>(new CommandDefinition("""
            UPDATE session_turns AS t
            SET status = 'interrupted', completed_at_ms = @Now, error_text = 'Task settled before turn started.'
            WHERE t.session_id = @SessionId AND t.status = 'queued'
              AND t.started_at_ms IS NULL AND t.completed_at_ms IS NULL AND t.provider_turn_ref IS NULL
              AND EXISTS (SELECT 1 FROM session_messages m WHERE m.turn_id = t.id)
              AND NOT EXISTS (
                  SELECT 1 FROM session_messages m WHERE m.turn_id = t.id
                    AND (m.session_id <> t.session_id OR m.delivery <> 'queued'
                         OR m.delivered_turn_id IS NOT NULL OR m.resolved_at_ms IS NOT NULL)
              )
            RETURNING id;
            """, new { SessionId = sessionId, Now = nowMs }, tx, cancellationToken: ct)).ConfigureAwait(false)).AsList();
        var interruptedMessages = await conn.ExecuteAsync(new CommandDefinition("""
            UPDATE session_messages SET delivery = 'interrupted'
            WHERE session_id = @SessionId AND delivery = 'queued'
              AND (turn_id IS NULL OR turn_id IN @TurnIds);
            """, new { SessionId = sessionId, TurnIds = interruptedTurnIds }, tx, cancellationToken: ct)).ConfigureAwait(false);
        var sessionConverged = interruptedTurnIds.Count > 0 && await conn.ExecuteAsync(new CommandDefinition("""
            UPDATE agent_sessions SET status = 'idle', updated_at_ms = @Now
            WHERE id = @SessionId AND status = 'queued'
              AND NOT EXISTS (
                  SELECT 1 FROM session_turns t WHERE t.session_id = @SessionId
                    AND LOWER(t.status) IN ('queued', 'running', 'verifying')
              );
            """, new { SessionId = sessionId, Now = nowMs }, tx, cancellationToken: ct)).ConfigureAwait(false) > 0;
        return (interruptedMessages > 0, sessionConverged);
    }

    internal static async Task<long> InsertSessionMessageAsync(SqliteConnection conn, SqliteTransaction tx, SessionMessage message, CancellationToken ct)
    {
        var ordinal = await conn.ExecuteScalarAsync<long>(new CommandDefinition("""
            INSERT INTO session_messages (id, session_id, kind, author_id, request_key, request_hash,
                                          target_turn_id, turn_id, delivered_turn_id, content, delivery, created_at_ms, attachments_json)
            VALUES (@Id, @SessionId, @Kind, @AuthorId, @RequestKey, @RequestHash, @TargetTurnId, @TurnId, @DeliveredTurnId,
                    @Content, @Delivery, @CreatedAtMs, @AttachmentsJson)
            RETURNING ordinal;
            """, new
        {
            message.Id, message.SessionId, message.Kind, message.AuthorId, message.RequestKey, message.RequestHash,
            message.TargetTurnId, message.TurnId, message.DeliveredTurnId, message.Content, message.Delivery,
            message.CreatedAtMs, AttachmentsJson = TrackMediaStore.Serialize(message.Attachments)
        }, tx, cancellationToken: ct)).ConfigureAwait(false);
        await CreationRepository.InsertResourceReceiptAsync(conn, tx, message.TrackSend, message.SessionId,
            message.CreatedAtMs, message.Id, ct, message.AuthorId).ConfigureAwait(false);
        foreach (var attachment in message.Attachments)
            await conn.ExecuteAsync(new CommandDefinition("""
                INSERT INTO track_media_refs (track_id, file_name)
                SELECT track_id, @FileName FROM agent_sessions WHERE id = @SessionId
                ON CONFLICT (track_id, file_name) DO NOTHING;
                """, new { message.SessionId, FileName = attachment.Id }, tx, cancellationToken: ct)).ConfigureAwait(false);
        return ordinal;
    }

    internal static async Task<bool> TransitionMessageAsync(SqliteConnection conn, SqliteTransaction tx,
        SessionMessage message, string expected, CancellationToken ct) =>
        await conn.ExecuteAsync(new CommandDefinition("""
            UPDATE session_messages
            SET target_turn_id = COALESCE(target_turn_id, @TargetTurnId),
                turn_id = COALESCE(@TurnId, turn_id), delivered_turn_id = @DeliveredTurnId, delivery = @Delivery
            WHERE session_id = @SessionId AND id = @Id AND delivery = @Expected
              AND (target_turn_id IS NULL OR @TargetTurnId IS target_turn_id)
              AND (turn_id IS NULL OR @TurnId IS NULL OR @TurnId IS turn_id)
              AND (@Delivery != 'withdrawn' OR turn_id IS NULL);
            """, new { message.SessionId, message.Id, message.TargetTurnId, message.TurnId,
                message.DeliveredTurnId, message.Delivery, Expected = expected }, tx, cancellationToken: ct)).ConfigureAwait(false) == 1;

    internal static Task<long> ReadMessageOrdinalAsync(SqliteConnection conn, SqliteTransaction tx,
        SessionMessage message, CancellationToken ct) =>
        conn.QuerySingleAsync<long>(new CommandDefinition("""
            SELECT ordinal FROM session_messages WHERE session_id = @SessionId AND id = @Id;
            """, new { message.SessionId, message.Id }, tx, cancellationToken: ct));

    internal static void RequireOne(int updated)
    {
        if (updated != 1)
            throw new InvalidOperationException("The persisted session input changed unexpectedly.");
    }
}
