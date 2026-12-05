using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel.Ports;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class NotifiableTurnWatermarkTests
{
    [Fact]
    public async Task UpgradeFrom34PreservesHistoricalTurnsAndWatermarks()
    {
        var dir = Directory.CreateTempSubdirectory("perga-upgrade35-");
        var dbPath = Path.Combine(dir.FullName, "test.db");
        var migrator = new SqliteMigrator();
        try
        {
            await new SqliteMigrator(migrator.Migrations.Where(m => m.Version <= 34).ToArray()).MigrateAsync(dbPath);
            await using var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False;Foreign Keys=True");
            await conn.OpenAsync();
            await conn.ExecuteAsync("""
                INSERT INTO areas(id, name, created_at_ms, updated_at_ms)
                VALUES ('area', 'Area', 1, 1), (@MemorySystemAreaId, 'Memory', 1, 1);
                INSERT INTO tracks(id, area_id, cwd, closed_at_ms, created_at_ms, updated_at_ms)
                VALUES ('open', 'area', '.', NULL, 1, 1), ('closed', 'area', '.', 100, 1, 1),
                       ('memory', @MemorySystemAreaId, '.', NULL, 1, 1);
                INSERT INTO agent_sessions(id, track_id, provider, archived_at_ms, created_at_ms, updated_at_ms)
                VALUES ('z-open', 'open', 'codex', NULL, 1, 1), ('a-open', 'open', 'codex', NULL, 1, 1),
                       ('no-turns', 'open', 'codex', NULL, 1, 1), ('running', 'open', 'codex', NULL, 1, 1),
                       ('null-completion', 'open', 'codex', NULL, 1, 1), ('archived', 'open', 'codex', 100, 1, 1),
                       ('task-owned', 'open', 'codex', NULL, 1, 1), ('closed', 'closed', 'codex', NULL, 1, 1),
                       ('memory', 'memory', 'codex', NULL, 1, 1);
                INSERT INTO tasks(id, track_id, block_id, task_key, kind, goal_or_cmd, status, session_id, owns_session, created_at_ms, updated_at_ms)
                VALUES ('task', 'open', 'block', 'task', 'subagent', 'test', 'running', 'task-owned', 1, 1, 1);
                INSERT INTO session_turns(id, session_id, turn_index, trigger_kind, status, completed_at_ms)
                VALUES ('completed', 'z-open', 1, 'user', 'Completed', 20),
                       ('failed', 'a-open', 1, 'user', 'FAILED', 40),
                       ('older', 'a-open', 2, 'user', 'completed', 15),
                       ('later-interrupted', 'a-open', 3, 'user', 'interrupted', 50),
                       ('running', 'running', 1, 'user', 'running', 60),
                       ('null-completion', 'null-completion', 1, 'user', 'completed', NULL),
                       ('archived', 'archived', 1, 'user', 'completed', 70),
                       ('task-owned', 'task-owned', 1, 'user', 'completed', 80),
                       ('closed', 'closed', 1, 'user', 'completed', 90),
                       ('memory', 'memory', 1, 'user', 'completed', 95);
                """, new { MemorySystemAreaId = MemoryTrackBinding.SystemAreaId });

            const string historicalTurnsSql = "SELECT id, session_id, turn_index, status, completed_at_ms FROM session_turns ORDER BY id;";
            var historicalTurns = await conn.QueryAsync<(string Id, string SessionId, int TurnIndex, string Status, long? CompletedAtMs)>(historicalTurnsSql);
            var before = (await conn.QueryAsync<(string TrackId, string SessionId, long? CompletedAtMs)>(
                OverlayRepository.ListOverlayWatermarksSql,
                new { MemorySystemAreaId = MemoryTrackBinding.SystemAreaId, IncludeClosed = 1 }))
                .Where(r => r.CompletedAtMs.HasValue)
                .ToLookup(r => r.TrackId, r => new NotifiableSessionWatermarkDto(r.SessionId, r.CompletedAtMs!.Value));
            NotifiableSessionWatermarkDto[] openWatermarks = [new("a-open", 40), new("z-open", 20)];
            NotifiableSessionWatermarkDto[] closedWatermarks = [new("closed", 90)];
            Assert.Equal(openWatermarks, before["open"]);
            Assert.Equal(closedWatermarks, before["closed"]);
            Assert.Equal(2, before.Count);
            await conn.CloseAsync();

            await migrator.MigrateAsync(dbPath);
            await conn.OpenAsync();
            Assert.Equal(SqliteMigrator.CurrentSchemaVersion,
                await conn.ExecuteScalarAsync<int>("SELECT MAX(version) FROM schema_migrations;"));
            Assert.Equal(1, await conn.ExecuteScalarAsync<int>(
                "SELECT partial FROM pragma_index_list('session_turns') WHERE name = 'idx_turns_session_notifiable_completed';"));
            Assert.Equal(historicalTurns,
                await conn.QueryAsync<(string Id, string SessionId, int TurnIndex, string Status, long? CompletedAtMs)>(historicalTurnsSql));
            await conn.CloseAsync();

            await using var store = await SqliteTrackStore.OpenAsync(dbPath, dir.FullName);
            var open = Assert.Single(await store.ListStoredTrackOverlaysAsync(includeClosed: false)).Overlay;
            Assert.Equal("open", open.TrackId);
            Assert.Equal(before["open"], open.NotifiableSessions!);
            var all = await store.ListStoredTrackOverlaysAsync(includeClosed: true);
            Assert.Equal(2, all.Count);
            foreach (var entry in all)
                Assert.Equal(before[entry.Overlay.TrackId], entry.Overlay.NotifiableSessions!);
        }
        finally { dir.Delete(recursive: true); }
    }

    [Theory]
    [InlineData(0)]
    [InlineData(1)]
    public async Task OverlayWatermarkPlanUsesCoveringIndexWithoutTurnScanOrTempSort(int includeClosed)
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await using var conn = h.OpenRawInspectConnection();
        var plan = await conn.QueryAsync<(int Id, int Parent, int Unused, string Detail)>(
            "EXPLAIN QUERY PLAN " + OverlayRepository.ListOverlayWatermarksSql,
            new { IncludeClosed = includeClosed, MemorySystemAreaId = MemoryTrackBinding.SystemAreaId });
        var details = plan.Select(row => row.Detail).ToArray();
        Assert.Contains(details, detail => detail.Contains("COVERING INDEX idx_turns_session_notifiable_completed", StringComparison.Ordinal));
        Assert.DoesNotContain(details, detail => detail == "SCAN t" || detail.StartsWith("SCAN t ", StringComparison.Ordinal) ||
            detail == "SCAN session_turns" || detail.StartsWith("SCAN session_turns ", StringComparison.Ordinal));
        Assert.DoesNotContain(details, detail => detail.Contains("USE TEMP B-TREE", StringComparison.Ordinal));
    }

    [Fact]
    public async Task SessionWatermarkPlanUsesCoveringIndex()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await using var conn = h.OpenRawInspectConnection();
        var plan = await conn.QueryAsync<(int Id, int Parent, int Unused, string Detail)>($"""
            EXPLAIN QUERY PLAN
            SELECT {SessionRepository.SessionColumns} FROM agent_sessions WHERE id = @Id;
            """, new { Id = "session" });
        Assert.Contains(plan, row => row.Detail.Contains("COVERING INDEX idx_turns_session_notifiable_completed", StringComparison.Ordinal));
    }
}
