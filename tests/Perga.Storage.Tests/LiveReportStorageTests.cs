using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel;
using Perga.Kernel.Ports;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class LiveReportStorageTests
{
    [Fact]
    public async Task FailedSettlementRollsBackDataAndItsEvent()
    {
        await using var harness = await StorageTestHarness.CreateAsync();
        var store = harness.Store;
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        await store.CreateTrackAsync(track, report, null, lead, default);

        var running = new TaskDto("task", track.Id, "flow:feed", "feed", 1, "command", null,
            AccessMode.ReadOnly, true, [], "fetch", StorageTestHarness.Json("""{"flowNode":true}"""), null, null,
            TaskRunStatus.Running, null, SemanticVerdict.None, null, 2000, 2000, RunCount: 1);
        await store.UpsertTaskAsync(running, null, default);
        var done = running with { Status = TaskRunStatus.Done, Outcome = FlowOutcome.Ok, UpdatedAtMs = 3000 };
        var write = new TrackDataWrite(track with { Data = StorageTestHarness.Json("""{"quote":1}"""), DataRev = 1, UpdatedAtMs = 3000 },
            StorageTestHarness.CreateEvent("track.updated"));
        var settlement = StorageTestHarness.CreateEvent("task.updated");
        using var db = harness.OpenRawInspectConnection();
        await db.ExecuteAsync("""
            CREATE TRIGGER reject_settlement BEFORE INSERT ON events
            WHEN NEW.kind = 'task.updated' BEGIN SELECT RAISE(ABORT, 'injected settlement failure'); END;
            """);

        await Assert.ThrowsAsync<SqliteException>(() => store.SettleTaskAsync(done, settlement, default, dataWrite: write));
        var beforeRetry = (await store.LoadTrackAggregateAsync(track.Id, default))!;
        Assert.Equal(0, beforeRetry.Track.DataRev);
        Assert.Equal(TaskRunStatus.Running, Assert.Single(beforeRetry.Tasks).Status);
        Assert.DoesNotContain(await store.ListEventsSinceAsync(0, track.Id), evt => evt.Kind == "track.updated");

        await db.ExecuteAsync("DROP TRIGGER reject_settlement;");
        await store.SettleTaskAsync(done, settlement, default, dataWrite: write);
        var afterRetry = (await store.LoadTrackAggregateAsync(track.Id, default))!;
        Assert.Equal(1, afterRetry.Track.DataRev);
        Assert.Equal(1, afterRetry.Track.Data.GetProperty("quote").GetInt32());
        Assert.Equal(FlowOutcome.Ok, Assert.Single(afterRetry.Tasks).Outcome);
    }

    [Fact]
    public async Task ComputeMigrationPreservesFactsAndHydratesAfterReopen()
    {
        var directory = Directory.CreateTempSubdirectory("perga-compute-migration-");
        var db = Path.Combine(directory.FullName, "perga.db");
        var options = new SqliteStorageOptions { DbPath = db, DataDir = directory.FullName };
        const string source = "export default data => ({quantity: data.quantity});";
        try
        {
            var migrations = SqliteMigrator.LoadEmbeddedMigrations();
            Assert.Equal("0036_track_compute.sql", Assert.Single(migrations, m => m.Version == 36).Name);
            var prior = migrations.Where(m => m.Version <= 35).ToArray();
            await new SqliteMigrator(prior).MigrateAsync(db);
            await using (var connection = new SqliteConnection($"Data Source={db};Pooling=False"))
            {
                await connection.OpenAsync();
                Assert.Equal("0035_notifiable_turn_watermark_index.sql", await connection.ExecuteScalarAsync<string>(
                    "SELECT name FROM schema_migrations ORDER BY version DESC LIMIT 1;"));
                Assert.Equal(1, await connection.ExecuteScalarAsync<int>(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name = 'idx_turns_session_notifiable_completed';"));
                Assert.Equal(0, await connection.ExecuteScalarAsync<int>(
                    "SELECT COUNT(*) FROM pragma_table_info('tracks') WHERE name = 'compute_source';"));
                await connection.ExecuteAsync("""
                    INSERT INTO areas (id, name, color, created_at_ms, updated_at_ms) VALUES ('area', 'Area', '#000000', 1, 1);
                    INSERT INTO tracks (id, area_id, cwd, created_at_ms, updated_at_ms, data_json, data_rev)
                    VALUES ('track', 'area', '/tmp', 1, 1, '{"quantity":6}', 2);
                    """);
            }

            await using (var store = new SqliteTrackStore(options))
            {
                await store.InitializeAsync();
                var initial = (await store.GetTrackAsync("track", default))!;
                Assert.Equal(0, initial.ComputeRev);
                Assert.False(initial.HasCompute);
                var update = initial with { ComputeRev = 1, HasCompute = true, UpdatedAtMs = 2 };
                var evt = StorageTestHarness.CreateEvent("track.updated", "track", "area", createdAtMs: 2);
                await store.UpdateTrackComputeAndEmitAsync(update, source, evt, default);
                var conflict = await Assert.ThrowsAsync<KernelException>(() =>
                    store.UpdateTrackComputeAndEmitAsync(update with { HasCompute = false }, null, evt, default));
                Assert.Equal(KernelErrorCode.Conflict, conflict.Code);
                Assert.Single(await store.ListEventsSinceAsync(0, "track"));
            }

            await using var reopened = new SqliteTrackStore(options);
            await reopened.InitializeAsync();
            var snapshot = (await reopened.LoadTrackAggregateAsync("track", default))!;
            var track = snapshot.Track;
            Assert.Equal(1, track.ComputeRev);
            Assert.True(track.HasCompute);
            Assert.Equal(source, snapshot.ComputeSource);
            Assert.True(Assert.Single(await reopened.ListTracksAsync()).HasCompute);
            Assert.Equal(2, track.DataRev);
            Assert.Equal(6, track.Data.GetProperty("quantity").GetInt32());
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }
}
