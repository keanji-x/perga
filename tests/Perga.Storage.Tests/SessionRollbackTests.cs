using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class SessionRollbackTests
{
    [Fact]
    public async Task UpgradeFromV40PreservesHistoryAndRetiresUnverifiedAnchors()
    {
        var directory = Directory.CreateTempSubdirectory("perga-rollback-");
        try
        {
            var path = Path.Combine(directory.FullName, "perga.db");
            var released = SqliteMigrator.LoadEmbeddedMigrations().Take(40).ToArray();
            Assert.Equal("f6d7d049646c765894038d89e357bd0e3af7c1f65180ec88ef39debcca83db5f", released[^1].ChecksumSha256);
            await new SqliteMigrator(released).MigrateAsync(path);
            await using var db = new SqliteConnection($"Data Source={path};Pooling=False");
            await db.OpenAsync();
            await db.ExecuteAsync("""
                INSERT INTO areas (id,name,color,created_at_ms,updated_at_ms) VALUES ('area','Area','#000000',1,1);
                INSERT INTO tracks (id,area_id,cwd,created_at_ms,updated_at_ms) VALUES ('track','area','/workspace',1,1);
                INSERT INTO agent_sessions (id,track_id,provider,created_at_ms,updated_at_ms) VALUES ('session','track','codex',1,1);
                INSERT INTO agent_sessions (id,track_id,provider,native_thread_id,created_at_ms,updated_at_ms)
                VALUES ('bound','track','codex','thread',1,1);
                INSERT INTO session_turns(id,session_id,turn_index,trigger_kind,status,provider_turn_ref,fork_anchor,superseded_by_epoch)
                VALUES ('old','session',1,'user','completed','delivered',NULL,2),
                       ('stale','bound',3,'user','completed',NULL,'legacy',NULL);
                """);
            await db.CloseAsync();
            await new SqliteMigrator().MigrateAsync(path);
            await db.OpenAsync();
            Assert.Equal([("bound", 3, false), ("session", 1, true)],
                await db.QueryAsync<(string, int, bool)>("SELECT id, rollback_floor_turn_index, rollback_starts_empty FROM agent_sessions ORDER BY id"));
            Assert.Equal(2, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM session_turns WHERE fork_anchor IS NULL AND superseded_by_epoch IS NULL"));
            Assert.Equal("delivered", await db.QuerySingleAsync<string>("""
                SELECT provider_turn_ref FROM session_turns
                WHERE id='old' AND fork_anchor IS NULL AND superseded_by_epoch IS NULL;
                """));
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task StaleUsageUpdateKeepsBoundThreadAndAnchor()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        await h.Store.RecordTurnAndItemsAsync(new("first", lead.Id, 1, lead.Epoch, "user", StorageTestHarness.Json("{}"),
            "completed", null, null, 1, 2, ForkAnchor: "anchor"), [], null, default);
        await h.Store.UpsertSessionAsync(lead with { NativeThreadId = null, ContextUsage = new(10, 1000, 3) }, null, default);
        var saved = Assert.Single((await h.Store.LoadTrackAggregateAsync(track.Id, default))!.Sessions);
        Assert.Equal(lead.NativeThreadId, saved.NativeThreadId);
        var turn = Assert.Single(await h.Store.ListSessionTurnsAsync(lead.Id));
        Assert.Null(turn.SupersededByEpoch);
        Assert.True(turn.HasForkAnchor);
    }

    [Theory]
    [InlineData("new_thread")]
    [InlineData("native_compact")]
    [InlineData("reset_context")]
    [InlineData("new_run")]
    [InlineData("epoch_handover")]
    [InlineData("provider")]
    public async Task FreshThreadRetiresActiveAnchors(string boundary)
    {
        await using var h = await StorageTestHarness.CreateAsync();
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var turn = new SessionTurnDto("old", lead.Id, 1, lead.Epoch, "user", StorageTestHarness.Json("{}"),
            "completed", null, null, 1, 2, ForkAnchor: "anchor");
        await h.Store.RecordTurnAndItemsAsync(turn, [], null, default);
        var fresh = lead with { NativeThreadId = null, Epoch = lead.Epoch + 1 };
        if (boundary == "new_run")
            await h.Store.UpsertTaskAsync(new("task", track.Id, "flow:run", "run", 1, "agent", null,
                AccessMode.ReadOnly, true, [], "run", null, null, null, TaskRunStatus.Running, null,
                SemanticVerdict.None, null, 1, 2, RunCount: 2), null, default, fresh, writeNewRunBoundary: true);
        else if (boundary == "epoch_handover")
            await h.Store.RecordTurnAndItemsAsync(turn with { Id = "handover", TurnIndex = 2, ForkAnchor = null }, [], fresh, default,
                invalidateForkAnchors: true, rollbackStartsEmpty: false);
        else if (boundary == "native_compact")
            await h.Store.RecordTurnAndItemsAsync(turn with { Id = "compact", TurnIndex = 2, ForkAnchor = null }, [], lead, default,
                invalidateForkAnchors: true);
        else if (boundary == "new_thread")
        {
            var updated = await h.Store.UpsertSessionAsync(lead with { NativeThreadId = "new" }, null, default);
            Assert.Equal((1, true), (updated.RollbackFloorTurnIndex, updated.RollbackStartsEmpty));
        }
        else if (boundary == "provider")
        {
            fresh = fresh with { Epoch = lead.Epoch, Provider = "claude" };
            await h.Store.UpsertSessionAsync(fresh, null, default);
            await h.Store.UpsertSessionAsync(lead with { NativeThreadId = "new" }, null, default);
        }
        else
            await h.Store.CompleteSessionResumeAsync(fresh, null, StorageTestHarness.CreateEvent("session.updated"),
                lead.Epoch, default, advanceEpoch: true, new(0, lead.Id, null, "epoch_boundary", StorageTestHarness.Json("{}"), 2));
        await h.Store.DisposeAsync();
        await using var reopened = new SqliteTrackStore(new SqliteStorageOptions { DbPath = h.DbPath, DataDir = h.DataDir });
        await reopened.InitializeAsync(default);
        var saved = Assert.Single((await reopened.LoadTrackAggregateAsync(track.Id, default))!.Sessions);
        var compact = boundary is "native_compact" or "epoch_handover";
        Assert.Equal((compact ? 2 : 1, !compact), (saved.RollbackFloorTurnIndex, saved.RollbackStartsEmpty));
        Assert.All(await reopened.ListSessionTurnsAsync(lead.Id), turn =>
        {
            Assert.Null(turn.SupersededByEpoch);
            Assert.False(turn.HasForkAnchor);
        });
    }

    [Fact]
    public async Task FailureAndStaleEpochLeaveNoPartialWritesAndRepeatedForksPreserveLineageAfterReopen()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        for (var i = 1; i <= 3; i++)
        {
            var turn = new SessionTurnDto($"t{i}", lead.Id, i, lead.Epoch, "user", StorageTestHarness.Json("{}"),
                "running", null, null, 100, null);
            await h.Store.RecordTurnAndItemsAsync(turn, [], null, default);
            await h.Store.RecordTurnAndItemsAsync(turn with { Status = "completed", ForkAnchor = $"anchor{i}" }, [], null, default);
        }
        await h.Store.SessionMessages.InsertAsync(new("pending", lead.Id, "user", "key",
            "hash", null, null, "pending", "queued", 100, "queue"), default);
        await h.Store.TrackWakes.EnqueueAsync(new(track.Id, "mail", null, StorageTestHarness.Json("{}")), default);
        Task Fork(int epoch, int through)
        {
            var updated = lead with { Epoch = epoch, NativeThreadId = $"fork{epoch}", UpdatedAtMs = 3000 + epoch };
            return h.Store.CompleteSessionRollbackAsync(updated, through,
                StorageTestHarness.CreateEvent("session.updated"), epoch - 1, default);
        }

        using (var db = h.OpenRawInspectConnection())
        {
            await db.ExecuteAsync("CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'failed'); END;");
            await Assert.ThrowsAsync<SqliteException>(() => Fork(2, 2));
            Assert.All(await h.Store.ListSessionTurnsAsync(lead.Id), t => Assert.Null(t.SupersededByEpoch));
            Assert.Empty(await h.Store.ListSessionItemsAsync(lead.Id));
            Assert.Single(await h.Store.SessionMessages.ListQueueAsync(lead.Id, default));
            Assert.Equal("pending", Assert.Single(await h.Store.TrackWakes.ListAsync(track.Id, default)).State);
            Assert.Equal(lead.NativeThreadId, await db.QuerySingleAsync<string>("SELECT native_thread_id FROM agent_sessions"));
            await db.ExecuteAsync("DROP TRIGGER reject_event;");
            await Fork(2, 2);
            await Assert.ThrowsAsync<InvalidOperationException>(() => Fork(2, 1));
            await Fork(3, 1);
            Assert.Empty(await h.Store.SessionMessages.ListQueueAsync(lead.Id, default));
            Assert.Equal("dropped", Assert.Single(await h.Store.TrackWakes.ListAsync(track.Id, default)).State);
            Assert.Equal(2, await db.ExecuteScalarAsync<int>("SELECT count(*) FROM events WHERE kind='session.updated'"));
            Assert.Empty(await db.QueryAsync("PRAGMA foreign_key_check;"));
        }
        await h.Store.DisposeAsync();
        await using var reopened = new SqliteTrackStore(new SqliteStorageOptions { DbPath = h.DbPath, DataDir = h.DataDir });
        await reopened.InitializeAsync(default);
        var saved = Assert.Single((await reopened.LoadTrackAggregateAsync(track.Id, default))!.Sessions);
        Assert.Equal((3, "fork3"), (saved.Epoch, saved.NativeThreadId));
        var turns = await reopened.ListSessionTurnsAsync(lead.Id);
        Assert.Equal([true, false, false], turns.Select(t => t.HasForkAnchor));
        Assert.Equal(["anchor1", null, null], turns.Select(t => t.ForkAnchor));
        Assert.Equal(new int?[] { null, 3, 2 }, turns.Select(t => t.SupersededByEpoch));
        var items = await reopened.ListSessionItemsAsync(lead.Id);
        Assert.DoesNotContain(items, i => i.Kind == "epoch_boundary");
        Assert.Equal(["user", "system"], items.Select(i => i.Kind));
        Assert.All(items, item => Assert.True(item.Payload.GetProperty("archived").GetBoolean()));
        Assert.Equal("pending", items[0].Payload.GetProperty("inputId").GetString());
        Assert.Equal("mail", items[1].Payload.GetProperty("wakeKind").GetString());
    }
}
