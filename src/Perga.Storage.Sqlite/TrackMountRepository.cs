using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel;
using Perga.Kernel.Ports;

namespace Perga.Storage.Sqlite;

internal sealed class TrackMountRepository(SqliteStoreContext context, TrackReadRepository tracks)
{
    public async Task<IReadOnlyList<TrackMountSpecDto>> ReadAsync(string trackId, CancellationToken ct)
    {
        context.EnsureInitialized();
        await using var conn = await context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        return await ReadMountsAsync(conn, tx: null, trackId, ct).ConfigureAwait(false);
    }

    public async Task<TrackComputeSourceSnapshot?> ReadComputeSnapshotAsync(string trackId, CancellationToken ct)
    {
        context.EnsureInitialized();
        await using var conn = await context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        // The provider's default BeginTransactionAsync requests a write lock.
        await using var tx = conn.BeginTransaction(deferred: true);
        if (await tracks.ReadComputeTrackAsync(conn, tx, trackId, ct).ConfigureAwait(false) is not { } source)
            return null;

        var tasks = await tracks.ReadTasksAsync(conn, tx, trackId, ct).ConfigureAwait(false);
        var sessions = await TrackReadRepository.ReadSessionsAsync(conn, tx, source.Track, ct).ConfigureAwait(false);
        var schedules = await TrackSchedulesRepository.ReadForTrackAsync(conn, tx, trackId, includeTerminal: true, ct)
            .ConfigureAwait(false);
        var mounts = await ReadMountsAsync(conn, tx, trackId, ct).ConfigureAwait(false);
        return new(source.Track, source.ComputeSource, tasks, sessions, schedules, mounts);
    }

    private static async Task<IReadOnlyList<TrackMountSpecDto>> ReadMountsAsync(
        SqliteConnection conn, SqliteTransaction? tx, string trackId, CancellationToken ct)
    {
        var rows = await conn.QueryAsync<TrackMountSpecDto>(new CommandDefinition(
            """
            SELECT m.name AS Name, m.source_track_id AS SourceTrackId, m.source_path AS Path, m.source AS Source
            FROM track_mounts m JOIN tracks t ON t.id = m.track_id
            WHERE m.track_id = @TrackId AND t.area_id != @SystemAreaId ORDER BY m.name;
            """, new { TrackId = trackId, SystemAreaId = MemoryTrackBinding.SystemAreaId }, tx, cancellationToken: ct))
            .ConfigureAwait(false);
        return rows.AsList();
    }

    public Task ReplaceAndEmitAsync(TrackDto track, IReadOnlyList<TrackMountSpecDto> mounts,
        EventEnvelopeDto evt, CancellationToken ct, Func<CancellationToken, Task>? beforeWrite)
    {
        context.EnsureInitialized();
        return context.Writer.EnqueueAsync(async (conn, tx, token) =>
        {
            if (beforeWrite is not null)
                await beforeWrite(token).ConfigureAwait(false);

            var updated = await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE tracks SET updated_at_ms = @UpdatedAtMs
                WHERE id = @Id AND closed_at_ms IS NULL AND area_id != @SystemAreaId;
                """, new { track.Id, track.UpdatedAtMs, SystemAreaId = MemoryTrackBinding.SystemAreaId },
                tx, cancellationToken: token)).ConfigureAwait(false);
            if (updated != 1)
                throw KernelException.Conflict("Track is no longer available for mount updates.");

            await conn.ExecuteAsync(new CommandDefinition(
                "DELETE FROM track_mounts WHERE track_id = @Id;", new { track.Id },
                tx, cancellationToken: token)).ConfigureAwait(false);
            foreach (var mount in mounts)
            {
                await conn.ExecuteAsync(new CommandDefinition(
                    """
                    INSERT INTO track_mounts (track_id, name, source_track_id, source_path, updated_at_ms, source)
                    VALUES (@Id, @Name, @SourceTrackId, @Path, @UpdatedAtMs, @Source);
                    """, new
                    {
                        track.Id, mount.Name, mount.SourceTrackId, mount.Path, track.UpdatedAtMs,
                        Source = mount.Source.ToString().ToLowerInvariant()
                    },
                    tx, cancellationToken: token)).ConfigureAwait(false);
            }

            await EventRepository.InsertEventInternalAsync(conn, tx, evt, token).ConfigureAwait(false);
        }, ct);
    }

    public async Task<IReadOnlyDictionary<string, TrackFactSnapshot>> ReadFactSnapshotsAsync(
        IReadOnlyList<string> sourceTrackIds, CancellationToken ct)
    {
        var snapshots = new Dictionary<string, TrackFactSnapshot>(StringComparer.Ordinal);
        if (sourceTrackIds.Count == 0)
            return snapshots;

        context.EnsureInitialized();
        await using var conn = await context.OpenReadConnectionAsync(ct).ConfigureAwait(false);
        var rows = await conn.QueryAsync<FactRow>(new CommandDefinition(
            """
            SELECT id AS Id, title AS Title, data_json AS DataJson, data_rev AS DataRev,
                   updated_at_ms AS UpdatedAtMs, closed_at_ms AS ClosedAtMs
            FROM tracks WHERE id IN @Ids AND area_id != @SystemAreaId;
            """, new { Ids = sourceTrackIds, SystemAreaId = MemoryTrackBinding.SystemAreaId },
            cancellationToken: ct)).ConfigureAwait(false);
        foreach (var row in rows)
        {
            snapshots.Add(row.Id, new TrackFactSnapshot(row.Title,
                context.Upcaster.UpcastObjectOrElement(row.DataJson, "tracks.data_json"),
                row.DataRev, row.UpdatedAtMs, row.ClosedAtMs));
        }
        return snapshots;
    }

    private sealed record FactRow(string Id, string Title, string DataJson, long DataRev, long UpdatedAtMs, long? ClosedAtMs);
}
