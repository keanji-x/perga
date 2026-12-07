using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel;
using Perga.Kernel.Ports;

namespace Perga.Storage.Sqlite;

/// <summary>Track/template/data updates and atomic Flow task/clock commits.</summary>
internal sealed class TrackUpdateRepository
{
    private readonly SqliteStoreContext _context;
    private readonly TaskRepository _taskRepository;

    private readonly ReportRepository _reportRepository;

    internal TrackUpdateRepository(SqliteStoreContext context, TaskRepository taskRepository, ReportRepository reportRepository)
    {
        _context = context;
        _taskRepository = taskRepository;
        _reportRepository = reportRepository;
    }

    internal static async Task UpdateDataInternalAsync(SqliteConnection conn, SqliteTransaction tx, TrackDto track, CancellationToken ct)
    {
        var expectedRev = checked(track.DataRev - 1);
        var updated = await conn.ExecuteAsync(new CommandDefinition(
            """
            UPDATE tracks SET data_json = @DataJson, data_rev = @DataRev, updated_at_ms = @UpdatedAtMs
            WHERE id = @Id AND data_rev = @ExpectedDataRev;
            """,
            new { DataJson = SqliteJsonUpcaster.SerializeElement(track.Data), track.DataRev, track.Id, track.UpdatedAtMs, ExpectedDataRev = expectedRev },
            tx, cancellationToken: ct)).ConfigureAwait(false);
        if (updated == 0)
            throw KernelException.Conflict($"Data revision conflict: expected {expectedRev}, but the track data was modified concurrently.");
    }

    public Task UpdateTrackComputeAndEmitAsync(TrackDto track, string? source, EventEnvelopeDto evt, CancellationToken ct, Action? beforeWrite)
    {
        _context.EnsureInitialized();
        return _context.Writer.EnqueueAsync(async (conn, tx, token) =>
        {
            beforeWrite?.Invoke();
            var expectedRev = checked(track.ComputeRev - 1);
            var updated = await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE tracks SET compute_source = @ComputeSource, compute_rev = @ComputeRev, updated_at_ms = @UpdatedAtMs
                WHERE id = @Id AND compute_rev = @ExpectedRev AND closed_at_ms IS NULL;
                """,
                new { track.Id, ComputeSource = source, track.ComputeRev, track.UpdatedAtMs, ExpectedRev = expectedRev },
                tx, cancellationToken: token)).ConfigureAwait(false);
            if (updated == 0)
                throw KernelException.Conflict($"Track compute revision conflict or Track closed (expected revision {expectedRev}).");
            await EventRepository.InsertEventInternalAsync(conn, tx, evt, token).ConfigureAwait(false);
        }, ct);
    }

    public Task UpdateTrackAndEmitAsync(TrackDto track, EventEnvelopeDto? evt, CancellationToken ct, bool writeData = false, Action? beforeWrite = null) =>
        UpdateTrackCoreAsync(track, null, evt, ct, writeData: writeData, beforeWrite: beforeWrite);

    public Task CloseChildTrackAndAppendReportAsync(TrackDto child, EventEnvelopeDto trackEvent, ParentReportCloseEntry report,
        CancellationToken ct, Action? beforeWrite) =>
        UpdateTrackCoreAsync(child, null, trackEvent, ct, beforeWrite: beforeWrite, parentReport: report);

    public Task<IReadOnlyDictionary<string, TaskSettlementResult>> UpdateTrackTemplateAndEmitAsync(TrackDto track, string? templateSnapshot, EventEnvelopeDto evt, CancellationToken ct, bool writeData = false, TrackFlowUpdate? flow = null, TemplateReportSeed? reportSeed = null, Action? beforeWrite = null) =>
        UpdateTrackCoreAsync(track, templateSnapshot, evt, ct, replaceTemplateSnapshot: true, writeData, flow, reportSeed, beforeWrite);

    public Task RecordFlowFileHashAsync(string trackId, long flowRev, string sha256, CancellationToken ct)
    {
        _context.EnsureInitialized();
        return _context.Writer.EnqueueAsync(async (conn, tx, token) =>
        {
            await conn.ExecuteAsync(new CommandDefinition(
                "UPDATE tracks SET flow_file_sha256=@Sha256 WHERE id=@TrackId AND flow_rev=@FlowRev;",
                new { TrackId = trackId, FlowRev = flowRev, Sha256 = sha256 }, tx, cancellationToken: token))
                .ConfigureAwait(false);
        }, ct);
    }

    public Task<IReadOnlyDictionary<string, TaskSettlementResult>> CommitTrackFlowAsync(
        TrackDto track,
        long expectedFlowRev,
        IReadOnlyList<TaskDto> upsertedTasks,
        IReadOnlyList<TrackScheduleDto> activeFlowSchedules,
        IReadOnlyList<string> canceledFlowScheduleIds,
        IReadOnlyList<EventEnvelopeDto> events,
        CancellationToken ct,
        Action? beforeWrite = null,
        IReadOnlyDictionary<string, string?>? settlingTasks = null,
        IReadOnlySet<string>? resetClockIds = null)
    {
        ArgumentNullException.ThrowIfNull(track);
        ArgumentNullException.ThrowIfNull(upsertedTasks);
        ArgumentNullException.ThrowIfNull(activeFlowSchedules);
        ArgumentNullException.ThrowIfNull(canceledFlowScheduleIds);
        ArgumentNullException.ThrowIfNull(events);
        _context.EnsureInitialized();

        return _context.Writer.EnqueueAsync(
            async (conn, tx, innerCt) =>
            {
                beforeWrite?.Invoke();
                var settled = await CommitTrackFlowInternalAsync(conn, tx, track, expectedFlowRev, upsertedTasks,
                    activeFlowSchedules, canceledFlowScheduleIds, innerCt, resetClockIds, settlingTasks).ConfigureAwait(false);
                foreach (var evt in events)
                {
                    await EventRepository.InsertEventInternalAsync(conn, tx, evt, innerCt).ConfigureAwait(false);
                }
                return settled;
            },
            ct);
    }

    public Task<IReadOnlyDictionary<string, TaskSettlementResult>> ArchiveFlowTasksAsync(
        string trackId, IReadOnlyList<TaskDto> archivedTasks, IReadOnlyList<string> canceledFlowScheduleIds,
        EventEnvelopeDto evt, CancellationToken ct, IReadOnlyDictionary<string, string?> settlingTasks)
    {
        _context.EnsureInitialized();
        return _context.Writer.EnqueueAsync(async (conn, tx, token) =>
        {
            var settled = await WriteFlowTasksInternalAsync(conn, tx, archivedTasks, settlingTasks, token).ConfigureAwait(false);
            var canceled = await CancelFlowSchedulesInternalAsync(conn, tx, trackId, canceledFlowScheduleIds, evt.CreatedAtMs, token)
                .ConfigureAwait(false);
            if (canceled > 0)
                await TrackSchedulesRepository.InsertSchedulesEventAsync(conn, tx, trackId, evt.AreaId, evt.CreatedAtMs, token)
                    .ConfigureAwait(false);
            await EventRepository.InsertEventInternalAsync(conn, tx, evt, token).ConfigureAwait(false);
            return settled;
        }, ct);
    }

    private async Task<IReadOnlyDictionary<string, TaskSettlementResult>> CommitTrackFlowInternalAsync(
        SqliteConnection conn, SqliteTransaction tx, TrackDto track, long expectedFlowRev,
        IReadOnlyList<TaskDto> upsertedTasks, IReadOnlyList<TrackScheduleDto> activeFlowSchedules,
        IReadOnlyList<string> canceledFlowScheduleIds, CancellationToken innerCt,
        IReadOnlySet<string>? resetClockIds = null, IReadOnlyDictionary<string, string?>? settlingTasks = null)
    {
        var updated = await conn.ExecuteAsync(new CommandDefinition(
            """
            UPDATE tracks
            SET flow_spec_json = @FlowSpecJson,
                flow_rev = @FlowRev,
                flow_file_sha256 = @FlowFileSha256,
                updated_at_ms = @UpdatedAtMs
            WHERE id = @Id AND flow_rev = @ExpectedFlowRev;
            """,
            new
            {
                FlowSpecJson = string.IsNullOrWhiteSpace(track.FlowSpecJson) ? FlowSyntax.DefaultFlowSpecJson : track.FlowSpecJson,
                track.FlowRev,
                track.FlowFileSha256,
                track.UpdatedAtMs,
                track.Id,
                ExpectedFlowRev = expectedFlowRev
            },
            transaction: tx,
            cancellationToken: innerCt)).ConfigureAwait(false);
        if (updated == 0)
        {
            throw KernelException.Conflict(
                $"Flow revision conflict: expected {expectedFlowRev}, but the track flow was modified concurrently.");
        }

        var settled = await WriteFlowTasksInternalAsync(conn, tx, upsertedTasks, settlingTasks, innerCt).ConfigureAwait(false);
        foreach (var schedule in activeFlowSchedules)
        {
            await TrackSchedulesRepository.UpsertFlowScheduleInternalAsync(conn, tx, schedule, innerCt,
                resetProgress: resetClockIds?.Contains(schedule.Id) == true).ConfigureAwait(false);
        }

        await CancelFlowSchedulesInternalAsync(conn, tx, track.Id, canceledFlowScheduleIds, track.UpdatedAtMs, innerCt)
            .ConfigureAwait(false);
        if (activeFlowSchedules.Count > 0 || canceledFlowScheduleIds.Count > 0)
            await TrackSchedulesRepository.InsertSchedulesEventAsync(conn, tx, track.Id, track.UpdatedAtMs, innerCt).ConfigureAwait(false);
        return settled;
    }

    private async Task<IReadOnlyDictionary<string, TaskSettlementResult>> WriteFlowTasksInternalAsync(
        SqliteConnection conn, SqliteTransaction tx, IReadOnlyList<TaskDto> upsertedTasks,
        IReadOnlyDictionary<string, string?>? settlingTasks, CancellationToken ct)
    {
        var settled = new Dictionary<string, TaskSettlementResult>(StringComparer.Ordinal);
        foreach (var task in upsertedTasks)
        {
            if (settlingTasks?.TryGetValue(task.Id, out var ownedSessionId) == true)
            {
                var result = await _taskRepository.SettleTaskInternalAsync(conn, tx, task, ownedSessionId,
                    wakePrompt: null, suppressDefaultWake: true, ct).ConfigureAwait(false);
                if (ownedSessionId is not null && result.QueueChanged)
                    settled[ownedSessionId] = result;
            }
            else
            {
                await _taskRepository.UpsertTaskInternalAsync(conn, tx, task, ct).ConfigureAwait(false);
            }
        }

        return settled;
    }

    private static async Task<int> CancelFlowSchedulesInternalAsync(
        SqliteConnection conn, SqliteTransaction tx, string trackId, IReadOnlyList<string> canceledFlowScheduleIds,
        long now, CancellationToken ct)
    {
        var canceled = 0;
        foreach (var scheduleId in canceledFlowScheduleIds)
        {
            canceled += await conn.ExecuteAsync(new CommandDefinition(
                $"""
                UPDATE track_schedules
                SET state = '{TrackScheduleStates.Canceled}', next_fire_at_ms = NULL, updated_at_ms = @Now
                WHERE track_id = @TrackId AND id = @ScheduleId AND node_key IS NOT NULL AND state = '{TrackScheduleStates.Active}';
                """,
                new { TrackId = trackId, ScheduleId = scheduleId, Now = now },
                transaction: tx,
                cancellationToken: ct)).ConfigureAwait(false);
        }
        return canceled;
    }

    private Task<IReadOnlyDictionary<string, TaskSettlementResult>> UpdateTrackCoreAsync(TrackDto track, string? templateSnapshot, EventEnvelopeDto? evt, CancellationToken ct, bool replaceTemplateSnapshot = false, bool writeData = false, TrackFlowUpdate? flow = null, TemplateReportSeed? reportSeed = null, Action? beforeWrite = null, ParentReportCloseEntry? parentReport = null)
    {
        ArgumentNullException.ThrowIfNull(track);
        _context.EnsureInitialized();

        var workspaceSpecJson = SqliteJsonUpcaster.SerializeElement(track.WorkspaceSpec);
        var templateInputsJson = SqliteJsonUpcaster.SerializeElement(track.TemplateInputs);
        var enabledPluginsJson = SqliteJsonUpcaster.SerializeStringList(track.EnabledPlugins);

        return _context.Writer.EnqueueAsync(
            async (conn, tx, innerCt) =>
            {
                beforeWrite?.Invoke();
                if (writeData)
                    await UpdateDataInternalAsync(conn, tx, track, innerCt).ConfigureAwait(false);

                var updatedTrack = await conn.ExecuteAsync(
                    new CommandDefinition(
                        """
                        UPDATE tracks
                        SET area_id = @AreaId,
                            title = @Title,
                            cwd = @Cwd,
                            workspace_driver = @WorkspaceDriver,
                            workspace_spec_json = @WorkspaceSpecJson,
                            lead_session_id = @LeadSessionId,
                            template_snapshot = CASE WHEN @ReplaceTemplateSnapshot = 1 THEN @TemplateSnapshot ELSE template_snapshot END,
                            template_id = @TemplateId,
                            template_inputs_json = @TemplateInputsJson,
                            enabled_plugins_json = @EnabledPluginsJson,
                            closed_at_ms = @ClosedAtMs,
                            pinned_at_ms = @PinnedAtMs,
                            sort_order = @SortOrder,
                            updated_at_ms = @UpdatedAtMs
                        WHERE id = @Id
                          AND (@OriginTrackId IS NULL OR (origin_track_id = @OriginTrackId AND closed_at_ms IS NULL));
                        """,
                        new
                        {
                            track.Id,
                            OriginTrackId = parentReport?.TrackId,
                            track.AreaId,
                            track.Title,
                            track.Cwd,
                            track.WorkspaceDriver,
                            WorkspaceSpecJson = workspaceSpecJson,
                            track.LeadSessionId,
                            track.TemplateId,
                            TemplateSnapshot = templateSnapshot,
                            ReplaceTemplateSnapshot = replaceTemplateSnapshot ? 1 : 0,
                            TemplateInputsJson = templateInputsJson,
                            EnabledPluginsJson = enabledPluginsJson,
                            track.ClosedAtMs,
                            track.PinnedAtMs,
                            track.SortOrder,
                            track.UpdatedAtMs
                        },
                        transaction: tx,
                        cancellationToken: innerCt)).ConfigureAwait(false);
                if (parentReport is not null && updatedTrack != 1)
                    throw KernelException.Conflict("Child Track state or origin changed before closing.");

                var settled = flow is not null
                    ? await CommitTrackFlowInternalAsync(conn, tx, track, flow.ExpectedRev, flow.Tasks,
                        flow.Clocks, flow.CanceledClockIds, innerCt, flow.ResetClockIds, flow.SettlingTasks).ConfigureAwait(false)
                    : new Dictionary<string, TaskSettlementResult>();
                if (track.ClosedAtMs is not null)
                    await conn.ExecuteAsync(new CommandDefinition($"""
                        UPDATE track_wakes SET state='{TrackWakeStates.Dropped}', reason='{TrackWakeReasons.TrackClosed}', updated_at_ms=@Now
                        WHERE track_id=@TrackId AND state IN ('{TrackWakeStates.Pending}','{TrackWakeStates.Delivering}');
                        """, new { TrackId = track.Id, Now = track.UpdatedAtMs }, tx, cancellationToken: innerCt)).ConfigureAwait(false);

                if (track.ClosedAtMs is not null)
                {
                    var canceled = await conn.ExecuteAsync(new CommandDefinition($"""
                        UPDATE track_schedules SET state='{TrackScheduleStates.Canceled}', next_fire_at_ms=NULL, updated_at_ms=@Now
                        WHERE track_id=@TrackId AND state='{TrackScheduleStates.Active}';
                        """, new { TrackId = track.Id, Now = track.UpdatedAtMs }, tx, cancellationToken: innerCt)).ConfigureAwait(false);
                    if (canceled > 0) await TrackSchedulesRepository.InsertSchedulesEventAsync(conn, tx, track.Id, track.UpdatedAtMs, innerCt).ConfigureAwait(false);
                }

                if (evt is not null)
                {
                    await EventRepository.InsertEventInternalAsync(conn, tx, evt, innerCt).ConfigureAwait(false);
                }
                if (reportSeed is not null)
                    await _reportRepository.SaveReportInternalAsync(conn, tx, track.Id, reportSeed.Document,
                        reportSeed.CompressedBlocks, reportSeed.AuthorSessionId, "Seed template report", reportSeed.Event,
                        innerCt, requireBlankReport: reportSeed.RequireBlankReport, requireNextRevision: true).ConfigureAwait(false);
                if (parentReport is not null)
                    await _reportRepository.SaveReportInternalAsync(conn, tx, parentReport.TrackId, parentReport.Document,
                        parentReport.CompressedBlocks, parentReport.AuthorSessionId, "Close child Track", parentReport.Event,
                        innerCt, requireNextRevision: true, revisionConflictMessage: "Report revision changed before saving.").ConfigureAwait(false);
                return settled;
            },
            ct);
    }
}
