using System.Security.Cryptography;
using System.Text;
using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class SqliteMigratorTests
{
    [Fact]
    public void EmbeddedInitMigration_MatchesFrozenSourceAndChecksum()
    {
        // Pin the released bytes independently of both the source and embedded resource.
        const string frozenSha256 = "05e8403f4c72725eb6afd5410ba4b500fa9f1073ef4488ab03a547db343d04cf";
        var init = Assert.Single(SqliteMigrator.LoadEmbeddedMigrations(), migration => migration.Version == 1);
        Assert.Equal(1, init.Version);
        Assert.Equal("0001_init.sql", init.Name);
        Assert.Equal(64, init.ChecksumSha256.Length);
        Assert.Equal(frozenSha256, init.ChecksumSha256);

        var sourceBytes = File.ReadAllBytes(FindRepoFile("src/Perga.Storage.Sqlite/Migrations/0001_init.sql"));
        Assert.Equal(frozenSha256, Convert.ToHexStringLower(SHA256.HashData(sourceBytes)));
        Assert.Equal(sourceBytes, Encoding.UTF8.GetBytes(init.Sql));
    }

    [Fact]
    public async Task V28BackfillsLiveAndArchivedBorrowedTaskOwnership()
    {
        var directory = Directory.CreateTempSubdirectory("perga-ownership-migration-");
        try
        {
            var dbPath = Path.Combine(directory.FullName, "old.db");
            var migrator = new SqliteMigrator();
            await new SqliteMigrator(migrator.Migrations.Take(27).ToArray()).MigrateAsync(dbPath);
            await using var db = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = dbPath, Pooling = false }.ToString());
            await db.OpenAsync();
            await db.ExecuteAsync("""
                INSERT INTO areas (id, name, created_at_ms, updated_at_ms) VALUES ('area', 'Area', 1, 1);
                INSERT INTO tracks (id, area_id, cwd, created_at_ms, updated_at_ms) VALUES ('track', 'area', '.', 1, 1);
                INSERT INTO tasks (id, track_id, block_id, task_key, kind, goal_or_cmd, context_json, archived_at_ms, created_at_ms, updated_at_ms)
                VALUES
                    ('wake', 'track', 'flow:wake', 'wake', 'flow_wake', 'wake', '{"flowNode":true}', NULL, 1, 1),
                    ('reuse', 'track', 'flow:reuse', 'reuse', 'subagent', 'reuse', '{"flowNode":true,"reuseSession":true}', NULL, 1, 1),
                    ('archived', 'track', 'flow:wake', '@archived:archived', 'flow_wake', 'wake', '{"flowNode":true}', 2, 1, 1),
                    ('fresh', 'track', 'flow:fresh', 'fresh', 'subagent', 'run', '{"flowNode":true,"reuseSession":false}', NULL, 1, 1),
                    ('spoof', 'track', 'other', 'spoof', 'flow_wake', 'run', '{"flowNode":true,"reuseSession":true}', NULL, 1, 1),
                    ('string', 'track', 'flow:string', 'string', 'subagent', 'run', '{"flowNode":true,"reuseSession":"true"}', NULL, 1, 1),
                    ('ordinary', 'track', 'block', 'ordinary', 'subagent', 'run', NULL, NULL, 1, 1);
                """);
            await db.CloseAsync();

            await migrator.MigrateAsync(dbPath);
            await db.OpenAsync();
            Assert.Equal(SqliteMigrator.CurrentSchemaVersion, await db.ExecuteScalarAsync<int>("SELECT MAX(version) FROM schema_migrations;"));
            Assert.Equal(["archived", "reuse", "wake"],
                await db.QueryAsync<string>("SELECT id FROM tasks WHERE owns_session = 0 ORDER BY id;"));
            Assert.Equal(4, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM tasks WHERE owns_session = 1;"));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task V32PreservesPreviouslyMigratedSessionAttachments()
    {
        var directory = Directory.CreateTempSubdirectory("perga-memory-migration-");
        try
        {
            var dbPath = Path.Combine(directory.FullName, "v31.db");
            var migrator = new SqliteMigrator();
            var v31 = migrator.Migrations.Where(migration => migration.Version <= 31).ToArray();
            await new SqliteMigrator(v31).MigrateAsync(dbPath);
            await using var db = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = dbPath, Pooling = false, ForeignKeys = true }.ToString());
            await db.OpenAsync();
            const string attachment = """[{"id":"img_example","fileName":"image.png","mimeType":"image/png"}]""";
            await db.ExecuteAsync("""
                INSERT INTO areas (id, name, created_at_ms, updated_at_ms) VALUES ('area', 'Area', 1, 1);
                INSERT INTO tracks (id, area_id, cwd, created_at_ms, updated_at_ms) VALUES ('track', 'area', '.', 1, 1);
                INSERT INTO agent_sessions (id, track_id, provider, created_at_ms, updated_at_ms)
                VALUES ('session', 'track', 'codex', 1, 1);
                INSERT INTO session_messages (id, session_id, kind, author_id, request_key, request_hash,
                    content, delivery, created_at_ms, attachments_json)
                VALUES ('message', 'session', 'queue', 'owner:installation', 'key', 'hash', 'An image', 'queued', 1, @Attachment);
                INSERT INTO track_media_refs (track_id, file_name) VALUES ('track', 'image.png');
                """, new { Attachment = attachment });
            await db.CloseAsync();

            await new SqliteMigrator(migrator.Migrations.Take(32).ToArray()).MigrateAsync(dbPath);
            await db.OpenAsync();
            Assert.Equal(32, await db.ExecuteScalarAsync<int>("SELECT MAX(version) FROM schema_migrations;"));
            Assert.Equal(v31[^1].ChecksumSha256, await db.ExecuteScalarAsync<string>(
                "SELECT checksum_sha256 FROM schema_migrations WHERE version = 31;"));
            Assert.Equal(attachment, await db.ExecuteScalarAsync<string>("SELECT attachments_json FROM session_messages WHERE id = 'message';"));
            Assert.Equal("image.png", await db.ExecuteScalarAsync<string>("SELECT file_name FROM track_media_refs WHERE track_id = 'track';"));
            Assert.Equal(0, await db.ExecuteScalarAsync<int>("SELECT COUNT(*) FROM memory_tracks;"));
            Assert.Empty(await db.QueryAsync("PRAGMA foreign_key_check;"));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task V33AddsNullableOriginWithoutBackfillingRetiredParentFields()
    {
        var directory = Directory.CreateTempSubdirectory("perga-track-origin-");
        try
        {
            var dbPath = Path.Combine(directory.FullName, "v32.db");
            var migrator = new SqliteMigrator();
            await new SqliteMigrator(migrator.Migrations.Take(32).ToArray()).MigrateAsync(dbPath);
            await using var db = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = dbPath, Pooling = false }.ToString());
            await db.OpenAsync();
            await db.ExecuteAsync("""
                INSERT INTO areas (id, name, created_at_ms, updated_at_ms) VALUES ('area', 'Area', 1, 1);
                INSERT INTO tracks (id, area_id, cwd, created_at_ms, updated_at_ms)
                VALUES ('parent', 'area', '.', 1, 1);
                INSERT INTO tracks (id, area_id, cwd, parent_track_id, parent_attempt_id, created_at_ms, updated_at_ms)
                VALUES ('child', 'area', '.', 'parent', 'attempt', 1, 1);
                """);
            await db.CloseAsync();

            await migrator.MigrateAsync(dbPath);
            await db.OpenAsync();
            var child = await db.QuerySingleAsync<(string? Origin, string Parent, string Attempt)>(
                "SELECT origin_track_id, parent_track_id, parent_attempt_id FROM tracks WHERE id = 'child';");
            Assert.Equal((null, "parent", "attempt"), child);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task MigrateAsync_OnFreshDatabase_SetsIncrementalAutoVacuumWalAndCreatesAllFrozenTablesAndIndexes()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"perga-migrator-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var dbPath = Path.Combine(tempDir, "fresh.db");
            var migrator = new SqliteMigrator();
            Assert.Equal(Enumerable.Range(1, SqliteMigrator.CurrentSchemaVersion), migrator.Migrations.Select(m => m.Version));
            Assert.Equal("0024_area_execution_target.sql", migrator.Migrations[23].Name);
            Assert.Equal("0025_track_flow.sql", migrator.Migrations[24].Name);
            Assert.Equal("0026_auth_users_sessions.sql", migrator.Migrations[25].Name);
            Assert.Equal("0027_session_runtime_activity.sql", migrator.Migrations[26].Name);
            Assert.Equal("0028_task_session_ownership.sql", migrator.Migrations[27].Name);
            Assert.Equal("0029_side_conversation_source.sql", migrator.Migrations[28].Name);
            Assert.Equal("0030_side_conversation_excerpt.sql", migrator.Migrations[29].Name);
            Assert.Equal("0031_session_message_attachments.sql", migrator.Migrations[30].Name);
            Assert.Equal("0032_memory_tracks.sql", migrator.Migrations[31].Name);
            Assert.Equal("0033_track_origin.sql", migrator.Migrations[32].Name);
            Assert.Equal("0034_assistant_preview_index.sql", migrator.Migrations[33].Name);
            Assert.Equal("0035_notifiable_turn_watermark_index.sql", migrator.Migrations[34].Name);
            Assert.Equal("0036_track_compute.sql", migrator.Migrations[35].Name);
            Assert.Equal("0037_track_mail_links.sql", migrator.Migrations[36].Name);
            Assert.Equal("0038_track_mounts.sql", migrator.Migrations[37].Name);
            Assert.Equal("0039_track_mount_source.sql", migrator.Migrations[38].Name);
            Assert.Equal("0040_session_context_usage_binding.sql", migrator.Migrations[39].Name);
            await migrator.MigrateAsync(dbPath);

            // Idempotent re-run on already-initialized v1 database must not create a spurious backup.
            await migrator.MigrateAsync(dbPath);
            Assert.False(File.Exists($"{dbPath}.bak-v1"));

            await using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = dbPath,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false
            }.ToString());
            await conn.OpenAsync();

            Assert.Equal(SqliteMigrator.CurrentSchemaVersion, await conn.ExecuteScalarAsync<long>("SELECT MAX(version) FROM schema_migrations;"));
            Assert.Equal("'data'", await conn.ExecuteScalarAsync<string>(
                "SELECT dflt_value FROM pragma_table_info('track_mounts') WHERE name = 'source';"));
            Assert.Equal(1L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('tracks') WHERE name = 'origin_track_id';"));
            Assert.Equal(1L, await conn.ExecuteScalarAsync<long>("SELECT partial FROM pragma_index_list('tracks') WHERE name = 'idx_tracks_origin';"));
            Assert.Equal(1L, await conn.ExecuteScalarAsync<long>("SELECT partial FROM pragma_index_list('session_items') WHERE name = 'idx_items_session_assistant_latest';"));
            Assert.Equal(1L, await conn.ExecuteScalarAsync<long>("SELECT partial FROM pragma_index_list('session_turns') WHERE name = 'idx_turns_session_notifiable_completed';"));
            Assert.Equal(1L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('areas') WHERE name = 'execution_target_id';"));
            Assert.Equal(3L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('tracks') WHERE name IN ('flow_spec_json', 'flow_rev', 'flow_file_sha256');"));
            Assert.Equal(5L, await conn.ExecuteScalarAsync<long>(
                "SELECT COUNT(*) FROM pragma_table_info('agent_sessions') WHERE name IN ('context_usage_provider', 'context_usage_native_thread_id', 'context_usage_model', 'context_usage_reasoning_effort', 'context_usage_epoch');"));
            Assert.Equal(4L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('tasks') WHERE name IN ('trigger_run_key', 'outcome', 'outcome_summary', 'archived_at_ms');"));
            Assert.Equal(1L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('track_schedules') WHERE name = 'node_key';"));
            Assert.Equal(13L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('track_wakes');"));
            Assert.Equal(0L, await conn.ExecuteScalarAsync<long>("SELECT [unique] FROM pragma_index_list('session_messages') WHERE name='idx_session_messages_input_turn';"));
            Assert.Equal(2L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('agent_sessions') WHERE name IN ('reasoning_effort', 'permission_mode');"));
            Assert.Equal(0L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('agent_sessions') WHERE name IN ('bound_task_id', 'bound_attempt_id');"));
            Assert.Equal(1L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('tasks') WHERE name = 'role';"));
            Assert.Equal(7L, await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM pragma_table_info('tasks') WHERE name IN ('session_id', 'run_count', 'worker_result_json', 'meta_json', 'gate_verdict_json', 'started_at_ms', 'finished_at_ms');"));
            var autoVacuum = await conn.ExecuteScalarAsync<long>("PRAGMA auto_vacuum;");
            var journalMode = await conn.ExecuteScalarAsync<string>("PRAGMA journal_mode;");
            Assert.Equal(2L, autoVacuum); // 2 == INCREMENTAL
            Assert.Equal("wal", journalMode, ignoreCase: true);

            var tables = (await conn.QueryAsync<string>(
                """
                SELECT name FROM sqlite_master
                WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
                ORDER BY name ASC;
                """)).ToHashSet(StringComparer.Ordinal);

            string[] expectedTables =
            [
                "schema_migrations",
                "read_receipt_meta",
                "read_receipts",
                "daily_tracks",
                "memory_tracks",
                "areas",
                "tracks",
                "reports",
                "report_revisions",
                "tasks",
                "agent_sessions",
                "session_turns",
                "session_items",
                "session_inputs",
                "creation_receipts",
                "track_workspace_preparations",
                "asks",
                "mails",
                "track_mail_links",
                "terminals",
                "events",
                "session_messages",
                "system_upgrade_receipts",
                "track_wakes",
                "track_schedules",
                "track_mounts",
                "session_message_steers",
                "track_media_refs",
                "execution_targets",
                "auth_users",
                "auth_sessions"
            ];

            Assert.Equal(expectedTables.OrderBy(static x => x), tables.OrderBy(static x => x));

            var indexes = (await conn.QueryAsync<string>(
                """
                SELECT name FROM sqlite_master
                WHERE type = 'index' AND name LIKE 'idx_%'
                ORDER BY name ASC;
                """)).ToHashSet(StringComparer.Ordinal);

            string[] expectedIndexes =
            [
                "idx_sessions_parent",
                "idx_sessions_source",
                "idx_creation_receipts_resource",
                "idx_asks_target",
                "idx_report_revisions_event",
                "idx_track_wakes_coalesce_pending",
                "idx_track_wakes_active",
                "idx_track_wakes_gc",
                "idx_track_schedules_due",
                "idx_track_schedules_track",
                "idx_memory_tracks_area",
                "idx_tracks_area",
                "idx_tracks_origin",
                "idx_tracks_parent",
                "idx_tasks_track_status",
                "idx_tasks_session",
                "idx_tasks_gate_blob_ref",
                "idx_sessions_track",
                "idx_turns_session_idx",
                "idx_turns_session_epoch",
                "idx_turns_session_notifiable_completed",
                "idx_items_session",
                "idx_items_session_assistant_latest",
                "idx_items_turn",
                "idx_inputs_delivery",
                "idx_asks_track",
                "idx_mails_pending_wake",
                "idx_mails_to_track",
                "idx_mails_mail_link",
                "idx_track_mail_links_track",
                "idx_terminals_track",
                "idx_events_track_id",
                "idx_events_created",
                "idx_session_items_blob_ref",
                "idx_session_messages_queue",
                "idx_session_messages_boot",
                "idx_session_messages_input_turn",
                "idx_items_message_ordinal",
                "idx_auth_users_single_owner",
                "idx_auth_sessions_active_user",
                "idx_auth_sessions_expires",
                "idx_auth_sessions_revoked"
            ];

            Assert.Equal(expectedIndexes.OrderBy(static x => x), indexes.OrderBy(static x => x));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task MigrateAsync_WhenAppliedChecksumIsTampered_ThrowsSqliteMigrationTamperedException()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"perga-tamper-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var dbPath = Path.Combine(tempDir, "tamper.db");
            var migrator = new SqliteMigrator();
            await migrator.MigrateAsync(dbPath);

            await using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = dbPath,
                Mode = SqliteOpenMode.ReadWrite,
                Pooling = false
            }.ToString()))
            {
                await conn.OpenAsync();
                await conn.ExecuteAsync(
                    "UPDATE schema_migrations SET checksum_sha256 = '0000000000000000000000000000000000000000000000000000000000000000' WHERE version = 1;");
            }

            var ex = await Assert.ThrowsAsync<SqliteMigrationTamperedException>(() => migrator.MigrateAsync(dbPath));
            Assert.Equal(1, ex.Version);
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task MigrateAsync_PendingV2Upgrade_CreatesOnlineBakV1BeforeApplyingAndRollsBackOnFailure()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"perga-upgrade-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var dbPath = Path.Combine(tempDir, "upgrade.db");
            var v1 = SqliteMigrator.LoadEmbeddedMigrations()[0];

            var v1Migrator = new SqliteMigrator([v1]);
            await v1Migrator.MigrateAsync(dbPath);

            await using (var connection = new SqliteConnection($"Data Source={dbPath};Pooling=False"))
            {
                await connection.OpenAsync();
                await connection.ExecuteAsync("""
                    INSERT INTO areas (id, name, color, created_at_ms, updated_at_ms)
                    VALUES ('area_v1', 'V1 Data', '#64748b', 0, 0);
                    """);
            }

            // 1. Failing v2 migration must create .bak-v1 BEFORE running v2 AND roll back live DB to v1.
            var failingV2 = SqliteMigration.Create(
                2,
                "0002_broken.sql",
                """
                ALTER TABLE areas ADD COLUMN notes TEXT DEFAULT '';
                INSERT INTO nonexistent_table_xyz VALUES (1);
                """);
            var failingMigrator = new SqliteMigrator([v1, failingV2]);
            await Assert.ThrowsAnyAsync<SqliteException>(() => failingMigrator.MigrateAsync(dbPath));

            var backupPath = $"{dbPath}.bak-v1";
            Assert.True(File.Exists(backupPath), "Online backup .bak-v1 must exist even when v2 fails.");

            await using (var liveConn = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = dbPath,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false
            }.ToString()))
            {
                await liveConn.OpenAsync();
                var liveVersion = await liveConn.ExecuteScalarAsync<long>("SELECT MAX(version) FROM schema_migrations;");
                Assert.Equal(1L, liveVersion);
            }

            // 2. Valid v2 migration creates fresh .bak-v1 and advances live DB to v2 while .bak-v1 preserves v1 snapshot.
            var validV2 = SqliteMigration.Create(
                2,
                "0002_add_area_notes.sql",
                "ALTER TABLE areas ADD COLUMN notes TEXT NOT NULL DEFAULT 'migrated-v2';");
            var v2Migrator = new SqliteMigrator([v1, validV2]);
            await v2Migrator.MigrateAsync(dbPath);

            Assert.True(File.Exists(backupPath));

            await using (var backupConn = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = backupPath,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false
            }.ToString()))
            {
                await backupConn.OpenAsync();
                var backupMaxVer = await backupConn.ExecuteScalarAsync<long>("SELECT MAX(version) FROM schema_migrations;");
                var backupAreaName = await backupConn.ExecuteScalarAsync<string>("SELECT name FROM areas WHERE id = 'area_v1';");
                Assert.Equal(1L, backupMaxVer);
                Assert.Equal("V1 Data", backupAreaName);
            }

            await using (var upgradedConn = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = dbPath,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false
            }.ToString()))
            {
                await upgradedConn.OpenAsync();
                var upgradedMaxVer = await upgradedConn.ExecuteScalarAsync<long>("SELECT MAX(version) FROM schema_migrations;");
                var notesDefault = await upgradedConn.ExecuteScalarAsync<string>("SELECT notes FROM areas WHERE id = 'area_v1';");
                Assert.Equal(2L, upgradedMaxVer);
                Assert.Equal("migrated-v2", notesDefault);
            }
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task MigrateAsync_PreExistingEmptySqliteFileAndTableRebuildForeignKeyCheck_EnforcesInvariants()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"perga-fkcheck-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var dbPath = Path.Combine(tempDir, "preexisting.db");

            // Touch an empty 1-page SQLite database with default auto_vacuum = NONE (0) before MigrateAsync runs
            await using (var touchConn = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = dbPath,
                Mode = SqliteOpenMode.ReadWriteCreate,
                Pooling = false
            }.ToString()))
            {
                await touchConn.OpenAsync();
                await touchConn.ExecuteAsync("CREATE TABLE temp_touch (x INT); DROP TABLE temp_touch;");
            }

            var v1 = SqliteMigrator.LoadEmbeddedMigrations()[0];
            await new SqliteMigrator([v1]).MigrateAsync(dbPath);

            await using (var checkConn = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = dbPath,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false
            }.ToString()))
            {
                await checkConn.OpenAsync();
                Assert.Equal(2L, await checkConn.ExecuteScalarAsync<long>("PRAGMA auto_vacuum;"));
            }

            // Migration using PRAGMA foreign_keys = OFF that leaves an orphan FK row must fail PRAGMA foreign_key_check and roll back!
            var badFkV2 = SqliteMigration.Create(
                2,
                "0002_orphan_fk.sql",
                """
                PRAGMA foreign_keys = OFF;
                INSERT INTO tracks (id, area_id, title, cwd, created_at_ms, updated_at_ms)
                VALUES ('trk_orphan', 'area_missing', 'Orphan', '/tmp', 1, 1);
                """);

            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                new SqliteMigrator([v1, badFkV2]).MigrateAsync(dbPath));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    private static string FindRepoFile(string relativePath)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName, relativePath);
            if (File.Exists(candidate))
            {
                return candidate;
            }

            dir = dir.Parent;
        }

        throw new FileNotFoundException($"Could not find '{relativePath}' walking upward from '{AppContext.BaseDirectory}'.");
    }
}
