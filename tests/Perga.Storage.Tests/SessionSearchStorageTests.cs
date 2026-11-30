using Perga.Contracts;
using Perga.Kernel.Ports;

namespace Perga.Storage.Tests;

public sealed class SessionSearchStorageTests
{
    [Fact]
    public async Task RecentPageUsesTimestampAndIdAndIncludesArchivedSessionsOnClosedTracks()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        var area = StorageTestHarness.CreateArea();
        await h.Store.UpsertAreaAsync(area, default);
        var (track, report, lead) = StorageTestHarness.CreateSeedTrack(leadSessionId: "ses_a", closedAtMs: 5_000);
        await h.Store.CreateTrackAsync(track, report, null, lead with { Title = null }, default);
        await h.Store.UpsertSessionAsync(lead with
        {
            Id = "ses_b",
            IsLead = false,
            Provider = "claude",
            ArchivedAtMs = 4_000
        }, null, default);
        await h.Store.UpsertSessionAsync(lead with { Id = "ses_c", IsLead = false, UpdatedAtMs = 3_000 }, null, default);

        var first = await h.Store.ReadSessionSearchItemsAsync(area.Id, null, null, 2, default);
        Assert.Equal(["ses_c", "ses_b"], first.Select(item => item.SessionId));
        Assert.Equal(new("ses_b", track.Id, area.Id, lead.Title, track.Title, area.Name,
            false, "claude", lead.Status, 4_000, 5_000, 2_000, SessionSearchTrackKind.Track, null, null), first[1]);
        var last = first[^1];
        var second = await h.Store.ReadSessionSearchItemsAsync(area.Id, null, (last.UpdatedAtMs, last.SessionId), 2, default);
        var item = Assert.Single(second);
        Assert.Equal(lead.Id, item.SessionId);
        Assert.True(item.IsLead);
        Assert.Null(item.Title);
    }

    [Fact]
    public async Task DailyAndMemoryBindingsDetermineRoutingAndDiscoveryScope()
    {
        await using var h = await StorageTestHarness.CreateAsync();
        var area = StorageTestHarness.CreateArea();
        var dailyArea = StorageTestHarness.CreateArea("test_daily_area", "Daily");
        var memoryArea = StorageTestHarness.CreateArea(MemoryTrackBinding.SystemAreaId, "Memory");
        await h.Store.UpsertAreaAsync(area, default);
        await SeedTrackAsync("ordinary", area);
        await SeedTrackAsync("daily", dailyArea, dailyDate: "2026-11-30");
        await SeedTrackAsync("global_memory", memoryArea, memory: new(MemoryTrackBinding.ScopeKeyFor(null), null, "global_memory"));
        await SeedTrackAsync("area_memory", memoryArea, memory: new(MemoryTrackBinding.ScopeKeyFor(area.Id), area.Id, "area_memory"));
        await SeedTrackAsync("unbound", dailyArea);

        var all = await h.Store.ReadSessionSearchItemsAsync(null, null, null, 10, default);
        Assert.Equal(["ordinary", "daily"], all.Select(item => item.TrackId));
        var daily = all[1];
        Assert.Equal(SessionSearchTrackKind.Daily, daily.TrackKind);
        Assert.Equal("2026-11-30", daily.DailyDate);
        Assert.Null(daily.MemoryAreaId);
        Assert.Equal(daily, Assert.Single(await h.Store.ReadSessionSearchItemsAsync(null, daily.TrackId, null, 10, default)));

        var scoped = await h.Store.ReadSessionSearchItemsAsync(area.Id, null, null, 10, default);
        Assert.Equal("ordinary", Assert.Single(scoped).TrackId);
        foreach (var areaId in new[] { dailyArea.Id, memoryArea.Id, "missing" })
            Assert.Empty(await h.Store.ReadSessionSearchItemsAsync(areaId, null, null, 10, default));
        Assert.Empty(await h.Store.ReadSessionSearchItemsAsync(null, "missing", null, 10, default));

        var global = Assert.Single(await h.Store.ReadSessionSearchItemsAsync(null, "global_memory", null, 10, default));
        Assert.Equal(SessionSearchTrackKind.Memory, global.TrackKind);
        Assert.Null(global.DailyDate);
        Assert.Null(global.MemoryAreaId);
        var areaMemory = Assert.Single(await h.Store.ReadSessionSearchItemsAsync(null, "area_memory", null, 10, default));
        Assert.Equal(SessionSearchTrackKind.Memory, areaMemory.TrackKind);
        Assert.Equal(area.Id, areaMemory.MemoryAreaId);
        Assert.Equal(memoryArea.Id, areaMemory.AreaId);

        async Task SeedTrackAsync(string id, AreaDto trackArea, string? dailyDate = null, MemoryTrackBinding? memory = null)
        {
            var (track, report, lead) = StorageTestHarness.CreateSeedTrack(id, trackArea.Id, $"ses_{id}");
            await h.Store.CreateTrackAsync(new(track, report, null, lead, [], null, null, [], dailyDate,
                dailyDate is not null || memory is not null ? trackArea : null) { MemoryBinding = memory }, null, default);
        }
    }
}
