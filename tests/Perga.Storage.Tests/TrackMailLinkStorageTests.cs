using System.Text.Json;
using Dapper;
using Microsoft.Data.Sqlite;
using Perga.Contracts;
using Perga.Kernel;
using Perga.Kernel.Ports;
using Perga.Storage.Sqlite;

namespace Perga.Storage.Tests;

public sealed class TrackMailLinkStorageTests
{
    [Fact]
    public async Task UpgradesVersion36AndPreservesLegacyMails()
    {
        var directory = Directory.CreateTempSubdirectory("perga-mail-links-");
        var dbPath = Path.Combine(directory.FullName, "perga.db");
        try
        {
            var oldMigrations = SqliteMigrator.LoadEmbeddedMigrations().Where(m => m.Version <= 36).ToArray();
            await new SqliteMigrator(oldMigrations).MigrateAsync(dbPath);

            await using (var db = new SqliteConnection($"Data Source={dbPath};Pooling=False"))
            {
                await db.ExecuteAsync("""
                    INSERT INTO areas(id,name,color,created_at_ms,updated_at_ms) VALUES('area','Area','#000000',1,1);
                    INSERT INTO tracks(id,area_id,cwd,created_at_ms,updated_at_ms) VALUES('track','area',@Cwd,1,1);
                    INSERT INTO mails(id,from_track_id,to_track_id,summary,body,created_at_ms)
                    VALUES('legacy','old-source','track','Legacy','Preserved',2);
                    """, new { Cwd = directory.FullName });
            }

            await using var store = await SqliteTrackStore.OpenAsync(dbPath, directory.FullName);
            var legacy = Assert.Single(await store.ListMailsAsync("track"));
            Assert.Equal(new MailDto("legacy", "old-source", "track", "Legacy", "Preserved", null, 2), legacy);
            Assert.Empty(await store.ListTrackMailLinksAsync("track", default));

            await using var upgraded = new SqliteConnection($"Data Source={dbPath};Pooling=False");
            Assert.Equal("0037_track_mail_links.sql", await upgraded.ExecuteScalarAsync<string>(
                "SELECT name FROM schema_migrations WHERE version = 37;"));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task MailLinksPaginatesWithinThreadAndReopensBeforeCascadingTrackDelete()
    {
        await using var harness = await StorageTestHarness.CreateAsync();
        var store = harness.Store;
        var area = StorageTestHarness.CreateArea();
        await store.UpsertAreaAsync(area, default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack();
        await store.CreateTrackAsync(track, report, null, lead, default);

        var first = new TrackMailLink("mlink_first", track.Id, "Reviewer", "pgm_prefix", 1);
        var second = first with { Id = "mlink_second" };
        var hash = TrackMailLinks.HashToken("first-secret");
        await store.CreateTrackMailLinkAsync(first, hash, default);
        var duplicateHash = await Assert.ThrowsAsync<KernelException>(
            () => store.CreateTrackMailLinkAsync(second, hash, default));
        Assert.Equal(KernelErrorCode.Conflict, duplicateHash.Code);
        var duplicateId = await Assert.ThrowsAsync<KernelException>(
            () => store.CreateTrackMailLinkAsync(first, TrackMailLinks.HashToken("other-secret"), default));
        Assert.Equal(KernelErrorCode.Conflict, duplicateId.Code);
        await store.CreateTrackMailLinkAsync(second, TrackMailLinks.HashToken("second-secret"), default);

        var inbound = new MailDto("mail_z", "external:" + first.Id, track.Id, "Question", "Incoming", null, 10,
            MailLinkId: first.Id, Direction: MailDirections.ExternalIn, SenderLabel: "Peer");
        var outbound = new MailDto("mail_a", track.Id, track.Id, "Answer", "Outgoing", 10, 10,
            inbound.Id, first.Id, MailDirections.ExternalOut);
        await WriteMailAsync(store, inbound, requestWake: true);
        var stored = await WriteMailAsync(store, outbound, requestWake: false);
        Assert.Equal(10, stored.CreatedAtMs);
        Assert.Equal(10, stored.ReadAtMs);
        Assert.Equal(inbound, Assert.Single(await store.ListMailsAsync(track.Id)));
        Assert.Null(await store.FindReceivedMailAsync(track.Id, outbound.Id, default));
        Assert.Equal(inbound.Id, Assert.Single((await store.ListExternalMailAsync(first.Id, null, 1, default))!).Id);
        Assert.Equal(outbound.Id, Assert.Single((await store.ListExternalMailAsync(first.Id, inbound.Id, 1, default))!).Id);
        Assert.Null(await store.ListExternalMailAsync(second.Id, inbound.Id, 1, default));

        await store.DisposeAsync();
        await using var reopened = await SqliteTrackStore.OpenAsync(harness.DbPath, harness.DataDir);
        var links = await reopened.ListTrackMailLinksAsync(track.Id, default);
        Assert.Contains(links, link => link.Id == first.Id && link is { MessageCount: 2, LastUsedAtMs: 10 });
        Assert.Equal(first.Id, (await reopened.FindActiveTrackMailLinkByTokenHashAsync(hash, default))?.Id);
        Assert.Equal(new[] { inbound, stored }, (await reopened.ListExternalMailAsync(first.Id, null, 10, default))!);
        var revoked = await reopened.RevokeTrackMailLinkAsync(track.Id, first.Id, 20, default);
        Assert.Equal(20L, revoked!.RevokedAtMs);
        Assert.Equal(revoked, await reopened.RevokeTrackMailLinkAsync(track.Id, first.Id, 30, default));
        Assert.Null(await reopened.FindActiveTrackMailLinkByTokenHashAsync(hash, default));
        Assert.Equal(inbound, Assert.Single(await reopened.ListMailsAsync(track.Id)));

        await reopened.DeleteTrackAsync(track.Id, default);
        await using var db = harness.OpenRawInspectConnection();
        Assert.Equal(0L, await db.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM track_mail_links;"));
        Assert.Equal(0L, await db.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM mails;"));
    }

    private static Task<MailDto> WriteMailAsync(SqliteTrackStore store, MailDto mail, bool requestWake) =>
        store.UpsertMailAsync(mail, new(null, "area_1", mail.ToTrackId, "mail.received",
            JsonSerializer.SerializeToElement(mail, JsonSerializerOptions.Web), mail.CreatedAtMs), default, requestWake);
}
