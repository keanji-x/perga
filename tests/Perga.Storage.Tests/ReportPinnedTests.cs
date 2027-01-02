using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Kernel;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class ReportPinnedTests
{
    [Fact]
    public async Task MigrationPreservesExistingReportsWithEmptyPin()
    {
        var directory = Directory.CreateTempSubdirectory("perga-report-pinned-");
        try
        {
            var path = Path.Combine(directory.FullName, "old.db");
            var migrator = new SqliteMigrator();
            await new SqliteMigrator(migrator.Migrations.Take(41).ToArray()).MigrateAsync(path);
            await using var db = new SqliteConnection($"Data Source={path};Pooling=False");
            await db.OpenAsync();
            await db.ExecuteAsync("""
                INSERT INTO areas (id, name, created_at_ms, updated_at_ms) VALUES ('area', 'Area', 1, 1);
                INSERT INTO tracks (id, area_id, cwd, created_at_ms, updated_at_ms) VALUES ('track', 'area', '.', 1, 1);
                INSERT INTO reports (track_id, doc_rev, summary, updated_at_ms) VALUES ('track', 7, 'existing', 1);
                """);
            await db.CloseAsync();

            await migrator.MigrateAsync(path);
            await db.OpenAsync();
            Assert.Equal((7, "existing", "", 0), await db.QuerySingleAsync<(int, string, string, int)>(
                "SELECT doc_rev, summary, pinned_markdown, pinned_rev FROM reports;"));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task PinAndEventCommitAtomicallyAndSurviveOrdinaryReportSaveAndReopen()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        await h.Store.UpsertAreaAsync(StorageTestHarness.CreateArea(), default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await h.Store.CreateTrackAsync(track, report with { PinnedMarkdown = "initial", PinnedRev = 1 }, null, lead, default);
        var evt = StorageTestHarness.CreateEvent("report.updated");
        using (var db = h.OpenRawInspectConnection())
        {
            await db.ExecuteAsync("""
                CREATE TRIGGER reject_pin BEFORE INSERT ON events WHEN NEW.kind = 'report.updated'
                BEGIN SELECT RAISE(ABORT, 'event failed'); END;
                """);
            await Assert.ThrowsAsync<SqliteException>(() =>
                h.Store.SaveReportPinnedAsync(track.Id, "brief", 2, 1, evt, default));
            await db.ExecuteAsync("DROP TRIGGER reject_pin;");
        }
        var before = (await h.Store.LoadTrackAggregateAsync(track.Id, default))!;
        Assert.Equal(("initial", 1), (before.Report.PinnedMarkdown, before.Report.PinnedRev));
        Assert.Equal(track.UpdatedAtMs, before.Track.UpdatedAtMs);
        await h.Store.SaveReportPinnedAsync(track.Id, "brief", 2, 1, evt, default);
        var stale = await Assert.ThrowsAsync<KernelException>(() =>
            h.Store.SaveReportPinnedAsync(track.Id, "stale", 2, 1, evt, default));
        Assert.Equal(KernelErrorCode.Conflict, stale.Code);
        Assert.Single(await h.Store.ListEventsSinceAsync(0));
        var pinned = (await h.Store.LoadTrackAggregateAsync(track.Id, default))!;
        Assert.Equal(evt.CreatedAtMs, pinned.Track.UpdatedAtMs);
        Assert.Equal(report.DocRev, pinned.Report.DocRev);
        await h.Store.SaveReportAsync(track.Id, report with { DocRev = 2 }, [], lead.Id, "edit", evt, default);
        await h.Store.DisposeAsync();

        await using var reopened = await SqliteTrackStore.OpenAsync(h.DbPath, h.DataDir);
        var result = (await reopened.LoadTrackAggregateAsync(track.Id, default))!.Report;
        Assert.Equal((2, "brief", 2), (result.DocRev, result.PinnedMarkdown, result.PinnedRev));
    }
}
