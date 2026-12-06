using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class TrackMountStorageTests
{
    [Fact]
    public async Task UpgradePersistsMountsAcrossReopenAndOnlyCascadesTheConsumer()
    {
        var directory = Directory.CreateTempSubdirectory("perga-mount-migration-");
        var db = Path.Combine(directory.FullName, "perga.db");
        var options = new SqliteStorageOptions { DbPath = db, DataDir = directory.FullName };
        var mount = new TrackMountSpecDto("quote", "source", "quotes/0700.HK");
        try
        {
            var prior = SqliteMigrator.LoadEmbeddedMigrations().Where(migration => migration.Version <= 37).ToArray();
            await new SqliteMigrator(prior).MigrateAsync(db);
            await using var connection = new SqliteConnection($"Data Source={db};Pooling=False");
            await connection.OpenAsync();
            Assert.Equal(37, await connection.ExecuteScalarAsync<int>("SELECT MAX(version) FROM schema_migrations;"));
            await connection.ExecuteAsync("""
                INSERT INTO areas (id, name, color, created_at_ms, updated_at_ms) VALUES
                    ('area', 'Area', '#000000', 1, 1), (@MemoryArea, 'Memory', '#000000', 1, 1);
                INSERT INTO tracks (id, area_id, cwd, title, created_at_ms, updated_at_ms, data_json, data_rev, closed_at_ms)
                VALUES ('source', 'area', '/tmp', 'Quotes', 1, 2, '{"quotes":{"0700.HK":42}}', 1, 2),
                       ('child', 'area', '/tmp', 'Child', 1, 1, '{}', 0, NULL),
                       ('mem', @MemoryArea, '/tmp', 'Memory', 1, 1, '{}', 0, NULL);
                """, new { MemoryArea = MemoryTrackBinding.SystemAreaId });

            await using (var store = new SqliteTrackStore(options))
            {
                await store.InitializeAsync();
                var child = (await store.GetTrackAsync("child", default))! with { UpdatedAtMs = 3 };
                var evt = StorageTestHarness.CreateEvent("track.updated", "child", "area", createdAtMs: 3);
                await store.ReplaceTrackMountsAndEmitAsync(child, [mount], evt, default);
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
                Assert.Equal(mount, Assert.Single(await store.ReadTrackMountsAsync("child", default)));
                Assert.Single(await store.ListEventsSinceAsync(0, "child"));
                await connection.ExecuteAsync("DROP TRIGGER reject_mount_event;");
            }

            await using var reopened = new SqliteTrackStore(options);
            await reopened.InitializeAsync();
            Assert.Equal(38, await connection.ExecuteScalarAsync<int>("SELECT MAX(version) FROM schema_migrations;"));
            Assert.Equal(mount, Assert.Single(await reopened.ReadTrackMountsAsync("child", default)));
            await reopened.DeleteTrackAsync("source", default);
            Assert.Empty(await reopened.ReadTrackFactSnapshotsAsync(["source"], default));
            Assert.Equal(mount, Assert.Single(await reopened.ReadTrackMountsAsync("child", default)));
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
