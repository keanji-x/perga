using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class TrackMountStorageTests
{
    [Fact]
    public async Task ComputePublisherReadUsesOneCommittedSnapshotAndExcludesSystemMemoryTracks()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        var store = h.Store;
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        await store.CreateTrackAsync(track, report, null, lead, default);
        var task = new TaskDto("task", track.Id, "flow:feed", "feed", 1, "command", null,
            AccessMode.ReadOnly, true, [], "fetch", null, null, null,
            TaskRunStatus.Running, null, SemanticVerdict.None, null, 2000, 2000, RunCount: 1);
        await store.UpsertTaskAsync(task, null, default);
        using var writer = h.OpenRawInspectConnection();
        await writer.ExecuteAsync("""
            UPDATE tracks SET data_json = '{"price":1}', data_rev = 1,
                compute_source = 'export default () => ({ total: 1 })', compute_rev = 1 WHERE id = 'trk_1';
            UPDATE reports SET blocks_json = 'invalid report JSON' WHERE track_id = 'trk_1';
            INSERT INTO track_schedules (id, track_id, source_kind, schedule_kind, title, prompt,
                timezone, run_at_ms, state, created_at_ms, updated_at_ms)
            VALUES ('schedule', 'trk_1', 'template', 'once', 'Pulse', 'Check', 'UTC', 1, 'done', 1, 1);
            INSERT INTO areas (id, name, color, created_at_ms, updated_at_ms) VALUES (@SystemArea, 'Memory', '#000000', 1, 1);
            INSERT INTO tracks (id, area_id, cwd, title, created_at_ms, updated_at_ms, compute_source)
            VALUES ('memory', @SystemArea, '/tmp', 'Memory', 1, 1, 'export default () => ({ private: true })');
            INSERT INTO track_mounts (track_id, name, source_track_id, updated_at_ms, source)
            VALUES ('trk_1', 'quote', 'first', 1, 'data'), ('memory', 'private', 'hidden', 1, 'val');
            """, new { SystemArea = MemoryTrackBinding.SystemAreaId });

        var upcaster = new SqliteJsonUpcaster();
        // Commit a new version after the reader has loaded the track row and before it reads dependencies.
        upcaster.RegisterMigration("tracks.data_json", 0, data =>
        {
            using var tx = writer.BeginTransaction();
            writer.Execute("""
                UPDATE tracks SET data_json = '{"v":1,"price":2}', data_rev = 2,
                    compute_source = 'export default () => ({ total: 2 })', compute_rev = 2 WHERE id = 'trk_1';
                UPDATE tasks SET status = 'done' WHERE id = 'task';
                UPDATE agent_sessions SET title = 'Updated' WHERE track_id = 'trk_1';
                UPDATE track_schedules SET state = 'canceled' WHERE track_id = 'trk_1';
                UPDATE track_mounts SET source_track_id = 'second', source = 'val' WHERE track_id = 'trk_1';
                """, transaction: tx);
            tx.Commit();
            return data;
        });
        await using var reader = new SqliteTrackStore(store.Options, upcaster: upcaster);
        await reader.InitializeAsync();

        var first = Assert.IsType<TrackComputeSourceSnapshot>(await reader.ReadTrackComputeSnapshotAsync(track.Id, default));
        Assert.Equal(1, first.Track.ComputeRev);
        Assert.Equal(1, first.Track.DataRev);
        Assert.Equal(1, first.Track.Data.GetProperty("price").GetInt32());
        Assert.Equal("export default () => ({ total: 1 })", first.ComputeSource);
        Assert.Equal(lead.Title, Assert.Single(first.Sessions).Title);
        Assert.Equal(TaskRunStatus.Running, Assert.Single(first.Tasks).Status);
        Assert.Equal(TrackScheduleStates.Done, Assert.Single(first.Schedules).State);
        Assert.Equal(new TrackMountSpecDto("quote", "first"), Assert.Single(first.Mounts));

        var second = Assert.IsType<TrackComputeSourceSnapshot>(await reader.ReadTrackComputeSnapshotAsync(track.Id, default));
        Assert.Equal(2, second.Track.ComputeRev);
        Assert.Equal(2, second.Track.DataRev);
        Assert.Equal(2, second.Track.Data.GetProperty("price").GetInt32());
        Assert.Equal("export default () => ({ total: 2 })", second.ComputeSource);
        Assert.Equal("Updated", Assert.Single(second.Sessions).Title);
        Assert.Equal(TaskRunStatus.Done, Assert.Single(second.Tasks).Status);
        Assert.Equal(TrackScheduleStates.Canceled, Assert.Single(second.Schedules).State);
        Assert.Equal(new TrackMountSpecDto("quote", "second", Source: TrackMountSource.Val), Assert.Single(second.Mounts));
        Assert.Null(await reader.ReadTrackComputeSnapshotAsync("memory", default));
        Assert.Empty(await reader.ReadTrackMountsAsync("memory", default));
        Assert.Null(await reader.ReadTrackComputeSnapshotAsync("unknown", default));
    }

    [Fact]
    public async Task UpgradePersistsMountsAcrossReopenAndOnlyCascadesTheConsumer()
    {
        var directory = Directory.CreateTempSubdirectory("perga-mount-migration-");
        var db = Path.Combine(directory.FullName, "perga.db");
        var options = new SqliteStorageOptions { DbPath = db, DataDir = directory.FullName };
        var mount = new TrackMountSpecDto("quote", "source", "quotes/0700.HK");
        var derived = new TrackMountSpecDto("summary", "source", Source: TrackMountSource.Val);
        try
        {
            var prior = SqliteMigrator.LoadEmbeddedMigrations().Where(migration => migration.Version <= 38).ToArray();
            await new SqliteMigrator(prior).MigrateAsync(db);
            await using var connection = new SqliteConnection($"Data Source={db};Pooling=False");
            await connection.OpenAsync();
            Assert.Equal(38, await connection.ExecuteScalarAsync<int>("SELECT MAX(version) FROM schema_migrations;"));
            await connection.ExecuteAsync("""
                INSERT INTO areas (id, name, color, created_at_ms, updated_at_ms) VALUES
                    ('area', 'Area', '#000000', 1, 1), (@MemoryArea, 'Memory', '#000000', 1, 1);
                INSERT INTO tracks (id, area_id, cwd, title, created_at_ms, updated_at_ms, data_json, data_rev, closed_at_ms)
                VALUES ('source', 'area', '/tmp', 'Quotes', 1, 2, '{"quotes":{"0700.HK":42}}', 1, 2),
                       ('child', 'area', '/tmp', 'Child', 1, 1, '{}', 0, NULL),
                       ('mem', @MemoryArea, '/tmp', 'Memory', 1, 1, '{}', 0, NULL);
                INSERT INTO track_mounts (track_id, name, source_track_id, source_path, updated_at_ms)
                VALUES ('child', 'quote', 'source', 'quotes/0700.HK', 1);
                """, new { MemoryArea = MemoryTrackBinding.SystemAreaId });

            await using (var store = new SqliteTrackStore(options))
            {
                await store.InitializeAsync();
                Assert.Equal(mount, Assert.Single(await store.ReadTrackMountsAsync("child", default)));
                var child = (await store.GetTrackAsync("child", default))! with { UpdatedAtMs = 3 };
                var evt = StorageTestHarness.CreateEvent("track.updated", "child", "area", createdAtMs: 3);
                await store.ReplaceTrackMountsAndEmitAsync(child, [mount, derived], evt, default);
                var sources = await store.ReadTrackFactSnapshotsAsync(["source", "mem", "absent"], default);
                var source = Assert.Single(sources).Value;
                Assert.Equal("Quotes", source.Title);
                Assert.Equal(2, source.ClosedAtMs);
                Assert.Equal(42, source.Data.GetProperty("quotes").GetProperty("0700.HK").GetInt32());

                await connection.ExecuteAsync("""
                    CREATE TRIGGER reject_mount_event BEFORE INSERT ON events
                    WHEN NEW.kind = 'track.updated' BEGIN SELECT RAISE(ABORT, 'injected event failure'); END;
                    """);
                await Assert.ThrowsAsync<SqliteException>(() =>
                    store.ReplaceTrackMountsAndEmitAsync(child with { UpdatedAtMs = 4 }, [], evt, default));
                Assert.Equal(3, (await store.GetTrackAsync("child", default))!.UpdatedAtMs);
                Assert.Equal([mount, derived], await store.ReadTrackMountsAsync("child", default));
                Assert.Single(await store.ListEventsSinceAsync(0, "child"));
                await connection.ExecuteAsync("DROP TRIGGER reject_mount_event;");
            }

            await using var reopened = new SqliteTrackStore(options);
            await reopened.InitializeAsync();
            Assert.Equal(SqliteMigrator.CurrentSchemaVersion, await connection.ExecuteScalarAsync<int>("SELECT MAX(version) FROM schema_migrations;"));
            Assert.Equal(["data", "val"], await connection.QueryAsync<string>("SELECT source FROM track_mounts ORDER BY name;"));
            Assert.Equal([mount, derived], await reopened.ReadTrackMountsAsync("child", default));
            await reopened.DeleteTrackAsync("source", default);
            Assert.Empty(await reopened.ReadTrackFactSnapshotsAsync(["source"], default));
            Assert.Equal([mount, derived], await reopened.ReadTrackMountsAsync("child", default));
            await reopened.DeleteTrackAsync("child", default);
            Assert.Empty(await reopened.ReadTrackMountsAsync("child", default));
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }
}
