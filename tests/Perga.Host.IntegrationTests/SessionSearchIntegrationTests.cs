using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Perga.Contracts;
using Perga.Host.Http;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Ports;
using Perga.ReportDoc;

namespace Perga.Host.IntegrationTests;

public sealed class SessionSearchIntegrationTests
{
    private const string SearchPath = "/api/v1/sessions/search";

    [Fact]
    public async Task SearchRanksMetadataAndPagesWithoutActivatingActorsOrOpeningProviders()
    {
        await using var cluster = new PergaHostTestCluster();
        var store = cluster.Services.GetRequiredService<ITrackStore>();
        var kernel = cluster.Services.GetRequiredService<IPergaKernel>();
        await store.UpsertAreaAsync(new("area_platform", "开发平台", "gray", null, [], 0, 1, 1), default);
        await store.UpsertAreaAsync(new("area_cache", "BuildCache", "gray", null, [], 0, 1, 1), default);
        var lead = await SeedTrackAsync(store, cluster.DataDir, "trk_index", "area_platform", "Index pipeline", "buildcache", 2);
        await SeedTrackAsync(store, cluster.DataDir, "trk_pipeline", "area_platform", "BuildCache pipeline", null, 20);
        await SeedTrackAsync(store, cluster.DataDir, "trk_maintenance", "area_cache", "Maintenance", null, 21);
        await AddAssistantAsync("ses_prefix_a", "BuildCache probes", 10);
        await AddAssistantAsync("ses_prefix_b", "BuildCache runner", 10);
        await AddAssistantAsync("ses_substring", "刷新 BuildCache", 13);
        await AddAssistantAsync("ses_fuzzy", "BuildToolsCache 迁移", 14);
        await AddAssistantAsync("ses_unrelated", "检查数据库", 30);

        var client = cluster.AuthenticatedClient;
        var ids = new List<string>();
        string? cursor = null;
        do
        {
            var page = await ReadPageAsync(client, "?q=%20BUILDCACHE%20&limit=2" + WithCursor(cursor));
            ids.AddRange(page.Items.Select(item => item.SessionId));
            Assert.InRange(page.Items.Count, 1, 2);
            cursor = page.NextCursor;
            Assert.InRange(ids.Count, 1, 7);
        } while (cursor is not null);
        Assert.Equal([lead.Id, "ses_trk_pipeline", "ses_prefix_b", "ses_prefix_a", "ses_substring",
            "ses_trk_maintenance", "ses_fuzzy"], ids);

        var cjk = await ReadPageAsync(client, $"?q={Uri.EscapeDataString("刷新")}&trackId=trk_index");
        Assert.Equal("ses_substring", Assert.Single(cjk.Items).SessionId);
        var combined = await ReadPageAsync(client, $"?q={Uri.EscapeDataString("开发平台 迁移")}&areaId=area_platform");
        Assert.Equal("ses_fuzzy", Assert.Single(combined.Items).SessionId);
        var codeIdentifier = await ReadPageAsync(client, "?q=buildtoolscache");
        Assert.Equal("ses_fuzzy", Assert.Single(codeIdentifier.Items).SessionId);
        var recent = await ReadPageAsync(client, "?q=%20&trackId=trk_index&limit=4");
        Assert.Equal(["ses_unrelated", "ses_fuzzy", "ses_substring", "ses_prefix_b"],
            recent.Items.Select(item => item.SessionId));
        Assert.NotNull(recent.NextCursor);
        recent = await ReadPageAsync(client, "?trackId=trk_index&limit=4" + WithCursor(recent.NextCursor));
        Assert.Equal(["ses_prefix_a", lead.Id], recent.Items.Select(item => item.SessionId));
        Assert.Null(recent.NextCursor);

        Assert.Equal(0, kernel.Actors.ActiveActorCount);
        Assert.Empty(cluster.AgentRuntime.OpenedSessions);
        Assert.Empty(cluster.AgentRuntime.ExecutedTurns);

        Task AddAssistantAsync(string id, string title, long at) => store.UpsertSessionAsync(
            lead with { Id = id, Title = title, IsLead = false, UpdatedAtMs = at }, null, default);
    }

    [Fact]
    public async Task SearchRanksByTheDisplayedTitleForLegacyPrimaryAndUntitledAssistant()
    {
        await using var cluster = new PergaHostTestCluster();
        var store = cluster.Services.GetRequiredService<ITrackStore>();
        await store.UpsertAreaAsync(new("area_test", "Test", "gray", null, [], 0, 1, 1), default);
        var legacy = await SeedTrackAsync(store, cluster.DataDir, "trk_legacy", "area_test", "  Release planning  ", "Lead", 10);
        var titled = await SeedTrackAsync(store, cluster.DataDir, "trk_titled", "area_test", "Lead operations", "Lead", 20);
        await store.UpsertSessionAsync(legacy with { Id = "ses_named", IsLead = false, UpdatedAtMs = 2 }, null, default);
        await store.UpsertSessionAsync(legacy with { Id = "ses_untitled", IsLead = false, Title = null, UpdatedAtMs = 3 }, null, default);
        await store.UpsertSessionAsync(legacy with { Id = "ses_empty", IsLead = false, Title = "", UpdatedAtMs = 4 }, null, default);
        await store.UpsertSessionAsync(titled with { Id = "ses_prefix", IsLead = false, Title = "Release planning notes", UpdatedAtMs = 5 }, null, default);

        var client = cluster.AuthenticatedClient;
        var lead = await ReadPageAsync(client, "?q=lead");
        Assert.Equal(["ses_named", titled.Id, "ses_prefix"], lead.Items.Select(item => item.SessionId));

        // Trimmed TrackTitle for untitled/legacy Primary scores exact (6) ahead of startsWith (5) and TrackTitle-only (3).
        var release = await ReadPageAsync(client, "?q=Release%20planning");
        Assert.Equal([legacy.Id, "ses_prefix", "ses_empty", "ses_untitled", "ses_named"], release.Items.Select(item => item.SessionId));

        // Only null session title falls back to "Assistant" (empty string stays "" matching frontend conversationDisplayTitle).
        var assistant = await ReadPageAsync(client, "?q=Assistant");
        Assert.Equal("ses_untitled", Assert.Single(assistant.Items).SessionId);
    }

    [Fact]
    public async Task SearchRequiresUserSessionAndRejectsInvalidArgumentsAndTamperedCursors()
    {
        await using var cluster = new PergaHostTestCluster();
        using var unauthorized = await cluster.Client.GetAsync(SearchPath);
        Assert.Equal(HttpStatusCode.Unauthorized, unauthorized.StatusCode);

        var store = cluster.Services.GetRequiredService<ITrackStore>();
        await store.UpsertAreaAsync(new("area_test", "Test", "gray", null, [], 0, 1, 1), default);
        await SeedTrackAsync(store, cluster.DataDir, "trk_one", "area_test", "First", "Query", 2);
        await SeedTrackAsync(store, cluster.DataDir, "trk_two", "area_test", "Second", "Query", 3);
        var client = cluster.AuthenticatedClient;
        var page = await ReadPageAsync(client, "?q=Query&limit=1");
        var cursor = Assert.IsType<string>(page.NextCursor);
        var tampered = (cursor[0] == 'A' ? "B" : "A") + cursor[1..];
        foreach (var query in new[]
        {
            "?areaId=area_test&trackId=trk_one",
            "?limit=0",
            "?limit=101",
            "?cursor=invalid",
            "?cursor=",
            "?q=Query&cursor=" + tampered,
            "?q=Different" + WithCursor(cursor),
            "?q=Query&areaId=area_test" + WithCursor(cursor),
            "?q=Query&trackId=trk_one" + WithCursor(cursor)
        })
        {
            using var response = await client.GetAsync(SearchPath + query);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            var error = await response.Content.ReadFromJsonAsync<ApiErrorResponse>(PergaJsonDefaults.ApiOptions);
            Assert.Equal("invalid_argument", error?.Code);
        }
    }

    private static async Task<SessionSearchPageDto> ReadPageAsync(HttpClient client, string query) =>
        (await client.GetFromJsonAsync<SessionSearchPageDto>(SearchPath + query, PergaJsonDefaults.ApiOptions))!;

    private static string WithCursor(string? cursor) => cursor is null ? "" : "&cursor=" + Uri.EscapeDataString(cursor);

    private static async Task<AgentSessionDto> SeedTrackAsync(ITrackStore store, string cwd, string trackId,
        string areaId, string trackTitle, string? title, long at)
    {
        var lead = new AgentSessionDto($"ses_{trackId}", trackId, true, title, "codex", null, null, 1, "idle", null, at, at);
        var empty = JsonSerializer.SerializeToElement(new { });
        var track = new TrackDto(trackId, areaId, trackTitle, cwd, "direct", empty, lead.Id, null, empty, [], null, null, 0, at, at);
        await store.CreateTrackAsync(new(track, new ReportDocument(1, "", "", []), null, lead, [], null, null, []), null, default);
        return lead;
    }
}
