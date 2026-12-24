using Dapper;
using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Storage.Sqlite;

/// <summary>Atomic epoch recovery, message/wake archival and resume boundaries.</summary>
internal sealed class SessionResumeRepository
{
    private readonly SqliteStoreContext _context;
    private readonly SessionRepository _sessionRepository;

    internal SessionResumeRepository(SqliteStoreContext context, SessionRepository sessionRepository)
    {
        _context = context;
        _sessionRepository = sessionRepository;
    }

    public Task CompleteSessionResumeAsync(AgentSessionDto session, PersistedSessionInput? unresolved,
        EventEnvelopeDto sessionEvent, int expectedEpoch, CancellationToken ct, SessionItemDto? boundary = null, Action? beforeWrite = null) =>
        CompleteRecoveryAsync(session, unresolved, sessionEvent, expectedEpoch, ct, boundary, null, beforeWrite);

    public Task CompleteSessionRollbackAsync(AgentSessionDto session, int throughTurnIndex, SessionItemDto boundary,
        EventEnvelopeDto sessionEvent, int expectedEpoch, CancellationToken ct, Action? beforeWrite = null) =>
        CompleteRecoveryAsync(session, null, sessionEvent, expectedEpoch, ct, boundary, throughTurnIndex, beforeWrite);

    private Task CompleteRecoveryAsync(AgentSessionDto session, PersistedSessionInput? unresolved,
        EventEnvelopeDto sessionEvent, int expectedEpoch, CancellationToken ct, SessionItemDto? boundary, int? throughTurnIndex, Action? beforeWrite) =>
        _context.Writer.EnqueueAsync(async (conn, tx, token) =>
        {
            beforeWrite?.Invoke();
            var opEpoch = expectedEpoch;
            var currentEpoch = await conn.QuerySingleAsync<int>(new CommandDefinition(
                "SELECT epoch FROM agent_sessions WHERE id=@Id;", new { session.Id }, tx, cancellationToken: token)).ConfigureAwait(false);
            if (currentEpoch != opEpoch || session.Epoch != opEpoch + (boundary is null ? 0 : 1))
                throw new InvalidOperationException("Session epoch changed during recovery.");
            if (boundary is not null)
            {
                // Archive before the boundary, in the same transaction as the sweep and epoch CAS.
                await conn.ExecuteAsync(new CommandDefinition("""
                    UPDATE session_messages SET delivery='interrupted', resolved_at_ms=@Now
                    WHERE session_id=@Id AND turn_id IS NULL AND delivery IN ('queued','dispatching','unknown');
                    INSERT INTO session_items(session_id, turn_id, kind, payload_json, created_at_ms, message_ordinal)
                    SELECT session_id, NULL, 'user',
                        json_object('v',1,'content',content,'inputId',id,'epoch',@Epoch,
                            'status','interrupted','archived',json('true'),'reason','session_reset'), @Now, ordinal
                    FROM session_messages m WHERE session_id=@Id AND turn_id IS NULL
                        AND delivery='interrupted' AND resolved_at_ms=@Now
                        AND NOT EXISTS(SELECT 1 FROM session_items i WHERE i.message_ordinal=m.ordinal)
                    ORDER BY ordinal;
                    INSERT INTO session_items(session_id, turn_id, kind, payload_json, created_at_ms)
                    SELECT @Id, NULL, 'system',
                        json_object('v',1,'content',payload_json,'wakeId',id,'wakeKind',kind,'epoch',@Epoch,
                            'status','interrupted','archived',json('true'),'reason','session_reset'), @Now
                    FROM track_wakes WHERE track_id=@TrackId AND state IN ('pending','delivering')
                        AND (target_session_id=@Id OR (target_session_id IS NULL AND EXISTS(
                            SELECT 1 FROM tracks WHERE id=@TrackId AND lead_session_id=@Id)))
                        AND kind IN ('mail','task_settled','ask_answered') ORDER BY ordinal;
                    UPDATE track_wakes SET state='dropped', reason='session_reset', updated_at_ms=@Now
                    WHERE track_id=@TrackId AND state IN ('pending','delivering')
                        AND (target_session_id=@Id OR (target_session_id IS NULL AND EXISTS(
                            SELECT 1 FROM tracks WHERE id=@TrackId AND lead_session_id=@Id)));
                    """, new { session.Id, session.TrackId, Now = session.UpdatedAtMs, Epoch = opEpoch },
                    tx, cancellationToken: token)).ConfigureAwait(false);
            }
            if (unresolved is not null)
                await SessionInputsRepository.MarkSessionInputResolvedAsync(conn, tx, unresolved, session.UpdatedAtMs, token).ConfigureAwait(false);
            if (boundary is not null)
                await SessionRepository.SupersedeActiveTurnsInternalAsync(conn, tx, session, throughTurnIndex, token).ConfigureAwait(false);
            await SessionRepository.UpsertSessionInternalAsync(conn, tx, session, token, replaceThread: boundary is not null).ConfigureAwait(false);
            if (boundary is not null)
                await _sessionRepository.InsertSessionItemsAsync(conn, tx, session.TrackId, [boundary], token).ConfigureAwait(false);
            await EventRepository.InsertEventInternalAsync(conn, tx, sessionEvent, token).ConfigureAwait(false);
        }, ct);
}
