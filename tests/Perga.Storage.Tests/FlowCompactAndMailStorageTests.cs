using System.Text.Json;
using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel.Flow;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class FlowCompactAndMailStorageTests
{
    [Fact]
    public async Task Migration40PreservesPreExistingSessionsWithoutInferringBindingAndRoundTripsNewBindings()
    {
        var tempDir = Directory.CreateTempSubdirectory("perga-m40-");
        var dbPath = Path.Combine(tempDir.FullName, "perga.db");
        try
        {
            var pre40 = SqliteMigrator.LoadEmbeddedMigrations().Where(m => m.Version <= 39).ToArray();
            await new SqliteMigrator(pre40).MigrateAsync(dbPath);
            await using (var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False"))
            {
                await conn.OpenAsync();
                await conn.ExecuteAsync("""
                    INSERT INTO areas(id, name, color, created_at_ms, updated_at_ms)
                    VALUES ('area_1', 'Area', '#000000', 1, 1);
                    INSERT INTO tracks(id, area_id, title, cwd, lead_session_id, created_at_ms, updated_at_ms)
                    VALUES ('trk_1', 'area_1', 'Legacy', @Cwd, 'ses_legacy', 1, 1);
                    INSERT INTO agent_sessions(id, track_id, provider, model, native_thread_id, epoch, status,
                        context_used_tokens, context_window_tokens, context_usage_at_ms, created_at_ms, updated_at_ms)
                    VALUES ('ses_legacy', 'trk_1', 'codex', 'gpt-5', 'thr_legacy', 1, 'idle', 750, 1000, 100, 1, 100);
                    """, new { Cwd = tempDir.FullName });
            }

            await using var store = new SqliteTrackStore(dbPath);
            await store.InitializeAsync();
            var legacyAgg = await store.LoadTrackAggregateAsync("trk_1", CancellationToken.None);
            var legacy = Assert.Single(legacyAgg!.Sessions);
            Assert.Equal(750, legacy.ContextUsage?.UsedTokens);
            Assert.Equal(1000, legacy.ContextUsage?.WindowTokens);
            Assert.Null(legacy.ContextUsageBinding);

            var bound = legacy with
            {
                ContextUsage = new SessionContextUsage(800, 1000, 200),
                ContextUsageBinding = new SessionContextUsageBinding("codex", "thr_legacy", "gpt-5", "high", 1),
                UpdatedAtMs = 200
            };
            await store.UpsertSessionAsync(bound, null, CancellationToken.None);

            var reloaded = Assert.Single((await store.LoadTrackAggregateAsync("trk_1", CancellationToken.None))!.Sessions);
            Assert.Equal(bound.ContextUsageBinding, reloaded.ContextUsageBinding);

            var cleared = reloaded with { ContextUsage = null, ContextUsageBinding = null, UpdatedAtMs = 300 };
            await store.UpsertSessionAsync(cleared, null, CancellationToken.None);
            var afterClear = Assert.Single((await store.LoadTrackAggregateAsync("trk_1", CancellationToken.None))!.Sessions);
            Assert.Null(afterClear.ContextUsage);
            Assert.Null(afterClear.ContextUsageBinding);
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            tempDir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task BootRecoveryPreservesRunningFlowCompactAndFlowMailWhileMarkingCompactingSessionUnknown()
    {
        var tempDir = Directory.CreateTempSubdirectory("perga-boot-cross-flow-");
        var dbPath = Path.Combine(tempDir.FullName, "perga.db");
        try
        {
            await using var store = new SqliteTrackStore(dbPath);
            await store.InitializeAsync();
            await using (var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False"))
            {
                await conn.OpenAsync();
                await conn.ExecuteAsync("""
                    INSERT INTO areas(id, name, color, created_at_ms, updated_at_ms)
                    VALUES ('area_1', 'Area', '#111111', 1, 1);
                    INSERT INTO tracks(id, area_id, title, cwd, lead_session_id, origin_track_id, created_at_ms, updated_at_ms)
                    VALUES ('trk_parent', 'area_1', 'Parent', @Cwd, 'ses_parent', NULL, 1, 1),
                           ('trk_child', 'area_1', 'Child', @Cwd, 'ses_child', 'trk_parent', 1, 1);
                    """, new { Cwd = tempDir.FullName });
            }

            await store.UpsertSessionAsync(new AgentSessionDto("ses_parent", "trk_parent", true, "Lead", "codex", "gpt-5", "thr_p", 1, "idle", null, 1, 1), null, CancellationToken.None);
            await store.UpsertSessionAsync(
                new AgentSessionDto("ses_child", "trk_child", true, "Lead", "codex", "gpt-5", "thr_c", 1, "compacting", null, 1, 1,
                    ContextUsage: new SessionContextUsage(600_000, 1_000_000, 1),
                    ContextUsageBinding: new SessionContextUsageBinding("codex", "thr_c", "gpt-5", null, 1)),
                null, CancellationToken.None);

            var flowCtx = JsonSerializer.SerializeToElement(new { flowNode = true });
            var compactTask = new TaskDto("tsk_compact", "trk_parent", FlowConstants.MakeBlockId("compact"), "compact", 1,
                "flow_compact", null, AccessMode.ReadOnly, true, [], "trk_child", flowCtx, null, null,
                TaskRunStatus.Running, null, SemanticVerdict.None, null, 1, 2, RunCount: 1);
            var mailTask = new TaskDto("tsk_mail", "trk_parent", FlowConstants.MakeBlockId("mail"), "mail", 1,
                "flow_mail", null, AccessMode.ReadOnly, true, [], "Summary", flowCtx, null, null,
                TaskRunStatus.Running, null, SemanticVerdict.None, null, 1, 2, RunCount: 1);
            var agentTask = new TaskDto("tsk_agent", "trk_parent", FlowConstants.MakeBlockId("work"), "work", 1,
                "agent", "codex", AccessMode.ReadWrite, true, [], "Do work", flowCtx, null, null,
                TaskRunStatus.Running, null, SemanticVerdict.None, null, 1, 2, RunCount: 1);
            var evt = new EventEnvelopeDto(null, "area_1", "trk_parent", "task.updated", JsonSerializer.SerializeToElement(new { }), 2);
            await store.UpsertTaskAsync(compactTask, evt, CancellationToken.None);
            await store.UpsertTaskAsync(mailTask, evt, CancellationToken.None);
            await store.UpsertTaskAsync(agentTask, evt, CancellationToken.None);

            var affected = await store.MarkInFlightInterruptedOnBootAsync(CancellationToken.None);
            Assert.Contains("trk_parent", affected);

            var tasks = (await store.LoadTrackAggregateAsync("trk_parent", CancellationToken.None))!.Tasks.ToDictionary(t => t.Id);
            Assert.Equal(TaskRunStatus.Running, tasks["tsk_compact"].Status);
            Assert.Equal(TaskRunStatus.Running, tasks["tsk_mail"].Status);
            Assert.Equal(TaskRunStatus.Failed, tasks["tsk_agent"].Status);

            var childSession = Assert.Single((await store.LoadTrackAggregateAsync("trk_child", CancellationToken.None))!.Sessions);
            Assert.Equal("unknown", childSession.Status);
            Assert.Equal("host_restarted", childSession.UnknownReason);
            Assert.Null(childSession.ContextUsageBinding);
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            tempDir.Delete(recursive: true);
        }
    }
}
