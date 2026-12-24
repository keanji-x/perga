using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class SessionRollbackTests
{
    [Fact]
    public async Task UpgradeLeavesExistingDeliveryReferencesUnanchored()
    {
        var directory = Directory.CreateTempSubdirectory("perga-rollback-");
        try
        {
            var path = Path.Combine(directory.FullName, "perga.db");
            await new SqliteMigrator(SqliteMigrator.LoadEmbeddedMigrations().Take(39).ToArray()).MigrateAsync(path);
            await using var db = new SqliteConnection($"Data Source={path};Pooling=False");
            await db.OpenAsync();
            await db.ExecuteAsync("""
                INSERT INTO areas (id,name,color,created_at_ms,updated_at_ms) VALUES ('area','Area','#000000',1,1);
                INSERT INTO tracks (id,area_id,cwd,created_at_ms,updated_at_ms) VALUES ('track','area','/workspace',1,1);
                INSERT INTO agent_sessions (id,track_id,provider,created_at_ms,updated_at_ms) VALUES ('session','track','codex',1,1);
                INSERT INTO session_turns(id,session_id,turn_index,trigger_kind,status,provider_turn_ref)
                VALUES ('old','session',1,'user','completed','delivered');
                """);
            await db.CloseAsync();
            await new SqliteMigrator().MigrateAsync(path);
            await db.OpenAsync();
            Assert.Equal("delivered", await db.QuerySingleAsync<string>("""
                SELECT provider_turn_ref FROM session_turns
                WHERE id='old' AND fork_anchor IS NULL AND superseded_by_epoch IS NULL;
                """));
        }
        finally { directory.Delete(true); }
    }

    [Theory]
    [InlineData(null)]
    [InlineData("other-thread")]
    public async Task OrdinarySaveCannotMoveTheThreadOrRetireItsTurns(string? staleThread)
    {
        await using var h = await StorageTestHarness.CreateAsync();
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        await h.Store.CreateTrackAsync(track, report, null, lead, default);
        var turn = new SessionTurnDto("active", lead.Id, 1, lead.Epoch, "user", StorageTestHarness.Json("{}"),
            "completed", null, null, 1, 2, ForkAnchor: "anchor");
        await h.Store.RecordTurnAndItemsAsync(turn, [], null, default);

        await h.Store.UpsertSessionAsync(lead with { NativeThreadId = staleThread, Title = "renamed" }, null, default);
        Assert.Null(Assert.Single(await h.Store.ListSessionTurnsAsync(lead.Id)).SupersededByEpoch);
        var saved = Assert.Single((await h.Store.LoadTrackAggregateAsync(track.Id, default))!.Sessions);
        Assert.Equal("renamed", saved.Title);
        Assert.Equal(lead.NativeThreadId, saved.NativeThreadId);
    }

    [Theory]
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
        {
            var handover = turn with { Id = "handover", TurnIndex = 2, ForkAnchor = null };
            var evt = StorageTestHarness.CreateEvent("session.updated");
            using var db = h.OpenRawInspectConnection();
            await db.ExecuteAsync("CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'failure'); END;");
            await Assert.ThrowsAsync<SqliteException>(() => h.Store.RecordTurnAndItemsAsync(
                handover, [], fresh, default, startNewContext: true, sessionEvent: evt));
            Assert.Null(Assert.Single(await h.Store.ListSessionTurnsAsync(lead.Id)).SupersededByEpoch);
            Assert.Equal(lead.NativeThreadId, await db.QuerySingleAsync<string>("SELECT native_thread_id FROM agent_sessions"));
            await db.ExecuteAsync("DROP TRIGGER reject_event;");
            await h.Store.RecordTurnAndItemsAsync(handover, [], fresh, default, startNewContext: true, sessionEvent: evt);
        }
        else if (boundary == "provider")
        {
            fresh = fresh with { Epoch = lead.Epoch, Provider = "claude" };
            await h.Store.UpsertSessionAsync(fresh, null, default, startNewContext: true);
            Assert.Null(Assert.Single((await h.Store.LoadTrackAggregateAsync(track.Id, default))!.Sessions).NativeThreadId);
            await h.Store.UpsertSessionAsync(fresh with { NativeThreadId = "new" }, null, default);
        }
        else
            await h.Store.CompleteSessionResumeAsync(fresh, null, StorageTestHarness.CreateEvent("session.updated"),
                lead.Epoch, default, new(0, lead.Id, null, "epoch_boundary", StorageTestHarness.Json("{}"), 2));
        await Assert.ThrowsAsync<InvalidOperationException>(() => h.Store.UpsertSessionAsync(lead, null, default));
        var current = Assert.Single((await h.Store.LoadTrackAggregateAsync(track.Id, default))!.Sessions);
        Assert.Equal(fresh.Provider, current.Provider);
        Assert.Equal(fresh.Epoch, current.Epoch);
        Assert.Equal(boundary == "provider" ? "new" : null, current.NativeThreadId);
        Assert.All(await h.Store.ListSessionTurnsAsync(lead.Id), t => Assert.Equal(fresh.Epoch, t.SupersededByEpoch));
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
            var boundary = new SessionItemDto(0, lead.Id, null, "epoch_boundary",
                System.Text.Json.JsonSerializer.SerializeToElement(new { epoch, reason = "rollback", throughTurnId = $"t{through}" }), updated.UpdatedAtMs);
            return h.Store.CompleteSessionRollbackAsync(updated, through, boundary,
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
        Assert.All(turns, turn => Assert.True(turn.HasForkAnchor));
        Assert.Equal(["anchor1", "anchor2", "anchor3"], turns.Select(t => t.ForkAnchor));
        Assert.Equal(new int?[] { null, 3, 2 }, turns.Select(t => t.SupersededByEpoch));
        var items = await reopened.ListSessionItemsAsync(lead.Id);
        Assert.Equal(["t2", "t1"], items.Where(i => i.Kind == "epoch_boundary").Select(i => i.Payload.GetProperty("throughTurnId").GetString()));
    }
}
