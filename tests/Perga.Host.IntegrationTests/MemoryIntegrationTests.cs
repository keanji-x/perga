using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Perga.AgentKit;
using Perga.Contracts;
using Perga.Host.Memory;
using Perga.Host.Mcp;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Events;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;
using Perga.MemoryKit;
using Perga.PolicyVm;
using Perga.ReportDoc;
using Perga.VcsKit;
using static Perga.Host.IntegrationTests.McpKernelAndVcsIntegrationTests;

namespace Perga.Host.IntegrationTests;

public sealed partial class MemoryIntegrationTests
{
    private const string McpPath = "/mcp/memory";
    private const string MemoryPath = "/api/v1/memory";
    private static InteropPrincipal.Human Owner => new();
    private const string ClearedContext = "<memory_context>\nMemory is now empty (previous entries were removed).\n</memory_context>\n";

    [Fact]
    public async Task AreaPatchPreservesTodayAndRejectsMemoryAndDeletedAreas()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        Assert.NotNull(await kernel.GetDailyTrackAsync(null, ct));
        await EnsureAsync(host, "/global/track", ct);

        using var daily = await host.AuthenticatedClient.PatchAsJsonAsync("/api/v1/areas/sys_daily", new { name = "Renamed Today" }, ct);
        Assert.Equal(HttpStatusCode.OK, daily.StatusCode);
        var patched = await daily.Content.ReadFromJsonAsync<AreaDto>(PergaJsonDefaults.ApiOptions, ct);
        Assert.Equal("sys_daily", patched?.Id);
        Assert.Equal("Renamed Today", (await store.GetAreaAsync("sys_daily", ct))?.Name);

        var memoryId = MemoryTrackBinding.SystemAreaId;
        var memory = await store.GetAreaAsync(memoryId, ct);
        Assert.NotNull(memory);
        using var memoryPatch = await host.AuthenticatedClient.PatchAsJsonAsync($"/api/v1/areas/{memoryId}", new { name = "Renamed Memory" }, ct);
        Assert.Equal(HttpStatusCode.NotFound, memoryPatch.StatusCode);
        var memoryWrite = await Assert.ThrowsAsync<KernelException>(() => store.UpdateAreaAsync(memory with { Name = "Renamed Memory" }, ct));
        Assert.Equal(KernelErrorCode.NotFound, memoryWrite.Code);
        Assert.Equal(memory.Name, (await store.GetAreaAsync(memoryId, ct))?.Name);

        var area = await kernel.CreateAreaAsync(new("Project"), ct);
        using var delete = await host.AuthenticatedClient.DeleteAsync($"/api/v1/areas/{area.Id}", ct);
        Assert.Equal(HttpStatusCode.NoContent, delete.StatusCode);
        using var deletedPatch = await host.AuthenticatedClient.PatchAsJsonAsync($"/api/v1/areas/{area.Id}", new { name = "Renamed Project" }, ct);
        Assert.Equal(HttpStatusCode.NotFound, deletedPatch.StatusCode);
        Assert.Null(await store.GetAreaAsync(area.Id, ct));
    }

    [Fact]
    public async Task TodayUsesDefaultWorkspaceAndRemainsVisibleBesideHiddenMemoryPlanner()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.DefaultWorkspaceDriver = DirectWorkspaceDriver.Id);
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (userTrack, _) = await host.CreateTrackAsync();
        var today = await host.AuthenticatedClient.GetFromJsonAsync<DailyTrackDto>("/api/v1/today/daily", PergaJsonDefaults.ApiOptions, ct);
        Assert.NotNull(today);
        var memory = await EnsureAsync(host, "/global/track", ct);

        var dailyTracks = await host.AuthenticatedClient.GetFromJsonAsync<TrackDto[]>("/api/v1/areas/sys_daily/tracks", PergaJsonDefaults.ApiOptions, ct);
        var daily = Assert.Single(dailyTracks!);
        Assert.Equal(today.TrackId, daily.Id);
        Assert.Equal(DirectWorkspaceDriver.Id, daily.WorkspaceDriver);
        var memoryTracks = await host.AuthenticatedClient.GetFromJsonAsync<TrackDto[]>("/api/v1/areas/sys_memory/tracks", PergaJsonDefaults.ApiOptions, ct);
        Assert.Empty(memoryTracks!);
        var overlays = await host.AuthenticatedClient.GetFromJsonAsync<TrackOverlaysResponseDto>("/api/v1/overlays", PergaJsonDefaults.ApiOptions, ct);
        Assert.Equal(new[] { today.TrackId, userTrack }.Order(StringComparer.Ordinal),
            overlays!.Tracks.Select(track => track.TrackId).Order(StringComparer.Ordinal));

        var dailyWorkspace = await kernel.Actors.GetOrActivate(today.TrackId).EnsureMountedAsync(ct);
        Assert.Equal(DirectWorkspaceDriver.Id, dailyWorkspace.DriverId);
        var memoryWorkspace = await kernel.Actors.GetOrActivate(memory.TrackId).EnsureMountedAsync(ct);
        Assert.Equal(VcsWorkspaceDriver.Id, memoryWorkspace.DriverId);
        Assert.True(memoryWorkspace.ManagedEmptyWorkspace);
        Assert.Null(memoryWorkspace.ProcessOverlayLayers);
        var memoryPath = Path.Combine(host.DataDir, "workspaces", memory.TrackId);
        Assert.True(Directory.Exists(memoryPath));
        Assert.Empty(Directory.EnumerateFileSystemEntries(memoryPath));
    }

    [Fact]
    public async Task EnabledMemoryPluginAndBuiltInMemoryHaveSeparateMounts()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        using var upstream = new HttpClient(new MemoryPluginHandler());
        await using var host = new PergaHostTestCluster(configureExtraServices: services =>
            services.AddSingleton(sp =>
            {
                var router = new McpPluginRouter(sp.GetRequiredService<IPergaKernel>(), new(), upstream);
                router.RegisterPlugin(new("memory", "http", "http://memory-plugin.test/mcp"));
                return router;
            }));
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        await kernel.PatchTrackAsync(trackId, new(EnabledPlugins: ["memory"]), ct);

        var turn = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Check MCP mounts", ct);
        var builtIn = Assert.IsType<McpServerConfig.HttpMcpServer>(turn.Spec.McpServers["perga_memory"]);
        var plugin = Assert.IsType<McpServerConfig.HttpMcpServer>(turn.Spec.McpServers["memory"]);
        Assert.EndsWith(McpPath, builtIn.Url, StringComparison.Ordinal);
        Assert.EndsWith("/mcp/p/memory", plugin.Url, StringComparison.Ordinal);
        var caller = await kernel.OpenMcpCallerAsync(sessionId, ct);
        Assert.Contains("list", await ListToolNamesAsync(host, McpPath, caller.Token, ct));
        Assert.Equal(["plugin_lookup"], await ListToolNamesAsync(host, "/mcp/p/memory", caller.Token, ct));
    }

    private sealed class MemoryPluginHandler : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            using var rpc = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(ct));
            var result = rpc.RootElement.GetProperty("method").GetString() switch
            {
                "tools/list" => (object)new { tools = new[] { new { name = "plugin_lookup", inputSchema = new { type = "object" } } } },
                _ => new { },
            };
            return new(HttpStatusCode.OK) { Content = JsonContent.Create(new { result }) };
        }
    }

    [Fact]
    public async Task MemoryPlannerRejectsMcpAndHttpCloseAndRemainsWritable()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var planner = await kernel.GetOrEnsureMemoryTrackAsync(null, ct);
        var lead = await kernel.OpenMcpCallerAsync(planner.LeadSessionId, ct);

        var close = await CallToolAsync(host, "/mcp/kernel", lead.Token, KernelMcpToolNames.TrackClose, new { }, ct);
        Assert.True(close.IsError);
        Assert.Contains("Memory Planner Tracks cannot be closed.", close.Text);
        using var patch = await host.AuthenticatedClient.PatchAsJsonAsync($"/api/v1/tracks/{planner.TrackId}", new { closed = true }, ct);
        Assert.Equal(HttpStatusCode.Forbidden, patch.StatusCode);
        Assert.Equal(planner, await kernel.GetOrEnsureMemoryTrackAsync(null, ct));
        Assert.Null((await kernel.GetTrackAggregateAsync(planner.TrackId, ct)).Track.ClosedAtMs);
        await SuccessfulCallAsync(host, lead, "put", Entry("still-writable"), ct);
        Assert.Equal("global/still-writable", Assert.Single((await ReadTrackAsync(host, planner, ct)).GetProperty("track").GetProperty("data")
            .GetProperty("entries").EnumerateArray()).GetProperty("ref").GetString());
    }

    [Fact]
    public async Task BuiltInMemoryTemplateIsPrivateWithThePublicTemplateDirectoryConfigured()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        var templates = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../../templates"));
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.TemplatesDirectory = templates);
        var kernel = host.Services.GetRequiredService<IPergaKernel>();

        var planner = await EnsureAsync(host, "/global/track", ct);
        Assert.Equal("memory", (await ReadTrackAsync(host, planner, ct)).GetProperty("track").GetProperty("templateId").GetString());
        Assert.Null(kernel.Templates.TryGetPolicy("memory"));
        AssertPublicTemplates(await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>("/api/v1/templates", ct));

        var area = await kernel.CreateAreaAsync(new("Project"), ct);
        const string message = "The built-in 'memory' template is reserved for Memory Planner Tracks.";
        using var create = await host.AuthenticatedClient.PostAsJsonAsync("/api/v1/tracks",
            new { areaId = area.Id, templateId = "memory" }, ct);
        Assert.Equal(HttpStatusCode.Forbidden, create.StatusCode);
        Assert.Equal(message, (await create.Content.ReadFromJsonAsync<JsonElement>(ct)).GetProperty("error").GetString());

        var ordinary = await kernel.CreateTrackAsync(new(area.Id), ct);
        var lead = await kernel.OpenMcpCallerAsync(ordinary.Sessions.Single().Id, ct);
        var catalog = await CallToolAsync(host, "/mcp/kernel", lead.Token, KernelMcpToolNames.TemplateList, new { }, ct);
        Assert.False(catalog.IsError, catalog.Text);
        AssertPublicTemplates(JsonSerializer.Deserialize<JsonElement>(catalog.Text));

        foreach (var request in new object[]
        {
            new { templateId = "memory" },
            new { source = "export default defineTemplate({ id: 'memory', title: 'Memory' });" }
        })
        {
            var refused = await Assert.ThrowsAsync<KernelException>(() => KernelMcpDispatcher.ExecuteGuardedAsync(
                kernel, lead, KernelMcpToolNames.TrackSet, JsonSerializer.SerializeToElement(request, PergaJsonDefaults.ApiOptions), ct));
            Assert.Equal(KernelErrorCode.Forbidden, refused.Code);
            Assert.Equal(message, refused.Message);
        }
        Assert.Null((await kernel.GetTrackAggregateAsync(ordinary.Track.Id, ct)).Track.TemplateId);

        static void AssertPublicTemplates(JsonElement items)
        {
            var ids = items.EnumerateArray().Select(item => item.GetProperty("id").GetString()).ToArray();
            Assert.Contains("equity-research", ids);
            Assert.DoesNotContain("memory", ids);
        }
    }

    [Fact]
    public async Task TrackReportAndHeaderProjectLiveMarkdownWithoutPersistingEntries()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.TemplatesDirectory = "");
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var area = await kernel.CreateAreaAsync(new("Project"), ct);
        var global = await EnsureAsync(host, "/global/track", ct);
        var local = await EnsureAsync(host, $"/areas/{area.Id}/track", ct);
        var globalTrack = (await ReadTrackAsync(host, global, ct)).GetProperty("track");
        Assert.Equal("memory", globalTrack.GetProperty("templateId").GetString());
        Assert.Equal("0", Metric(globalTrack, "Entries"));
        var initial = await ReadTrackAsync(host, local, ct);
        Assert.Equal("memory", initial.GetProperty("track").GetProperty("templateId").GetString());
        Assert.Equal([("builtin:memory", "val:pinned"), ("builtin:memory", "val:topics")],
            initial.GetProperty("report").GetProperty("blocks").EnumerateArray()
            .Where(block => block.GetProperty("kind").GetString() == "widget")
            .Select(block => block.GetProperty("payload"))
            .Select(payload => (payload.GetProperty("use").GetString(), payload.GetProperty("from").GetString())));
        Assert.Equal("0 B / 1.2 KB", Metric(initial.GetProperty("track"), "Pinned"));
        Assert.True(!initial.GetProperty("track").GetProperty("templateHeaderView").TryGetProperty("rules", out var rules)
            || rules.ValueKind == JsonValueKind.Null || rules.GetArrayLength() == 0);

        var directory = Directory.CreateDirectory(Path.Combine(host.DataDir, "memory", "global"));
        await File.WriteAllTextAsync(Path.Combine(directory.FullName, "manual.md"), "# Shared note\n\nFrom disk.", ct);
        Assert.Equal("# Shared note\n\nFrom disk.", (await ReadTrackAsync(host, global, ct)).GetProperty("track").GetProperty("data")
            .GetProperty("entries")[0].GetProperty("body").GetString());
        var globalViews = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{global.TrackId}/views", ct);
        Assert.Empty(globalViews.GetProperty("widgets").EnumerateObject());
        Assert.Empty(globalViews.GetProperty("diagnostics").EnumerateArray());
        var manualNote = globalViews.GetProperty("computed").GetProperty("topics").GetProperty("entries")[0];
        Assert.Equal("global/manual", manualNote.GetProperty("ref").GetString());
        Assert.False(manualNote.TryGetProperty("repeatedSummary", out _));

        var lead = await kernel.OpenMcpCallerAsync(local.LeadSessionId, ct);
        var put = await SuccessfulCallAsync(host, lead, "put", Entry("local", "Use the runbook.", pinned: true), ct);
        var track = (await ReadTrackAsync(host, local, ct)).GetProperty("track");
        var data = track.GetProperty("data");
        Assert.Equal(area.Id, data.GetProperty("areaId").GetString());
        Assert.Equal("area/local", Assert.Single(data.GetProperty("entries").EnumerateArray()).GetProperty("ref").GetString());
        Assert.Equal("1", Metric(track, "Global Inherited"));
        Assert.Equal("1", Metric(track, "Entries"));
        Assert.Equal($"{data.GetProperty("pinnedUsedBytes").GetInt32()} B / 1.2 KB", Metric(track, "Pinned"));
        var store = host.Services.GetRequiredService<ITrackReadStore>();
        Assert.Empty(Assert.IsType<TrackDto>(await store.GetTrackAsync(local.TrackId, ct)).Data.EnumerateObject());

        var uri = $"/api/v1/tracks/{local.TrackId}";
        var views = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>(uri + "/views", ct);
        Assert.Equal("Use the runbook.", views.GetProperty("computed").GetProperty("pinned").GetProperty("entries")[0].GetProperty("body").GetString());
        await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, lead, KernelMcpToolNames.ReportRead,
            JsonSerializer.SerializeToElement(new { }), ct);
        var commit = await Assert.ThrowsAsync<KernelException>(() => KernelMcpDispatcher.ExecuteGuardedAsync(
            kernel, lead, KernelMcpToolNames.ReportCommit, JsonSerializer.SerializeToElement(new
            {
                ops = new[] { new { op = "upsert", blockKind = "prose", markdown = "Do not persist this." } }
            }), ct));
        Assert.Equal(KernelErrorCode.PolicyDenied, commit.Code);
        Assert.Equal(initial.GetProperty("report").GetProperty("docRev").GetInt32(), (await kernel.ReadReportAsync(local.TrackId, ct: ct)).DocRev);

        var patched = await Assert.ThrowsAsync<KernelException>(() => KernelMcpDispatcher.ExecuteGuardedAsync(
            kernel, lead, KernelMcpToolNames.DataPatch, JsonSerializer.SerializeToElement(new { patch = new { entries = Array.Empty<string>() } }), ct));
        Assert.Equal(KernelErrorCode.Forbidden, patched.Code);
        var detached = await Assert.ThrowsAsync<KernelException>(() => KernelMcpDispatcher.ExecuteGuardedAsync(
            kernel, lead, KernelMcpToolNames.TrackSet, JsonSerializer.SerializeToElement(new { clear = true }), ct));
        Assert.Equal(KernelErrorCode.Forbidden, detached.Code);
        using var clear = await host.AuthenticatedClient.DeleteAsync(uri + "/template", ct);
        Assert.Equal(HttpStatusCode.Forbidden, clear.StatusCode);

        await SuccessfulCallAsync(host, lead, "delete", new { key = "local", expectedEtag = put.GetProperty("etag").GetString() }, ct);
        var after = (await ReadTrackAsync(host, local, ct)).GetProperty("track");
        Assert.Equal("0", Metric(after, "Entries"));
        Assert.Empty(after.GetProperty("data").GetProperty("entries").EnumerateArray());
        views = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>(uri + "/views", ct);
        Assert.Empty(views.GetProperty("computed").GetProperty("pinned").GetProperty("entries").EnumerateArray());

        foreach (var binding in new[] { global, local })
        {
            var persisted = Assert.IsType<TrackDto>(await store.GetTrackAsync(binding.TrackId, ct));
            Assert.Empty(persisted.Data.EnumerateObject());
            Assert.Equal(0, persisted.DataRev);
        }

        using var oldBrowse = await host.AuthenticatedClient.GetAsync(MemoryPath + "/global", ct);
        Assert.Equal(HttpStatusCode.NotFound, oldBrowse.StatusCode);

        static string? Metric(JsonElement track, string label) =>
            track.GetProperty("templateHeaderView").GetProperty("metrics").EnumerateArray()
                .Single(metric => metric.GetProperty("label").GetString() == label).GetProperty("value").GetString();
    }

    [Fact]
    public async Task MemoryProjectionKeepsFactsSeparateFromComputedEntryBodies()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.TemplatesDirectory = "");
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var store = host.Services.GetRequiredService<ITrackStore>();
        var planner = await EnsureAsync(host, "/global/track", ct);
        var directory = Directory.CreateDirectory(Path.Combine(host.DataDir, "memory", "global"));
        const string body = "# Release checklist\n\nVerify the release candidate against the runbook.";
        await File.WriteAllTextAsync(Path.Combine(directory.FullName, "release.md"), body, ct);
        var caller = await kernel.OpenMcpCallerAsync(planner.LeadSessionId, ct);
        const string code = "export default data => ({ entryCount: data.entries?.length ?? 0 });";

        var before = (await store.GetTrackAsync(planner.TrackId, ct))!;
        var set = await Assert.ThrowsAsync<KernelException>(() =>
            KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ComputeSet,
                JsonSerializer.SerializeToElement(new { code }), ct));
        Assert.Equal(KernelErrorCode.Forbidden, set.Code);
        var read = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ComputeRead,
            JsonSerializer.SerializeToElement(new { }), ct);
        var views = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{planner.TrackId}/views", ct);
        var durable = (await store.GetTrackAsync(planner.TrackId, ct))!;
        Assert.Equal(before.ComputeRev, durable.ComputeRev);
        Assert.Equal(before.DataRev, durable.DataRev);
        Assert.True(JsonElement.DeepEquals(before.Data, durable.Data));
        Assert.False(durable.HasCompute);
        foreach (var result in new[] { read, views })
        {
            Assert.Equal(durable.ComputeRev, result.GetProperty("computeRev").GetInt64());
            Assert.Equal(durable.DataRev, result.GetProperty("dataRev").GetInt64());
            Assert.True(JsonElement.DeepEquals(durable.Data, result.GetProperty("data")));
            Assert.False(result.GetProperty("data").TryGetProperty("entries", out _));
        }

        var entry = Assert.Single(views.GetProperty("computed").GetProperty("topics").GetProperty("entries").EnumerateArray());
        Assert.Equal(body, entry.GetProperty("body").GetString());
    }

    [Theory]
    [InlineData(1000)]
    [InlineData(950)]
    public async Task MemoryWidgetsPreserveAllPinnedAndTopicEntriesAndFullBodies(int entriesPerView)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.TemplatesDirectory = "");
        var planner = await EnsureAsync(host, "/global/track", ct);
        var directory = Directory.CreateDirectory(Path.Combine(host.DataDir, "memory", "global"));
        var longBody = new string('λ', 3100) + "\n\nThe end of the full note.";
        foreach (var (prefix, pinned) in new[] { ("pinned", "true"), ("topic", "false") })
        {
            // Hand-written files are readable even beyond the Planner's pinned write budget.
            for (var i = 0; i < entriesPerView; i++)
            {
                var body = i == entriesPerView - 1 ? longBody : $"Short note {i}.";
                var content = $"---\ntitle: \"{prefix} {i}\"\nsummary: \"Separate summary\"\npinned: {pinned}\nsources: [\"Team handbook\"]\n---\n{body}";
                await File.WriteAllTextAsync(Path.Combine(directory.FullName, $"{prefix}-{i}.md"), content, ct);
            }
        }

        var projection = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{planner.TrackId}/views", ct);
        Assert.Empty(projection.GetProperty("diagnostics").EnumerateArray());
        foreach (var (kind, prefix) in new[] { ("pinned", "pinned"), ("topics", "topic") })
        {
            var view = projection.GetProperty("computed").GetProperty(kind);
            Assert.Equal(kind, view.GetProperty("kind").GetString());
            var entries = view.GetProperty("entries");
            Assert.Equal(entriesPerView, entries.GetArrayLength());
            Assert.Equal(Enumerable.Range(0, entriesPerView).Select(i => $"global/{prefix}-{i}").Order(),
                entries.EnumerateArray().Select(entry => entry.GetProperty("ref").GetString()).Order());
            var longEntry = Assert.Single(entries.EnumerateArray(),
                entry => entry.GetProperty("ref").GetString() == $"global/{prefix}-{entriesPerView - 1}");
            Assert.Equal(longBody, longEntry.GetProperty("body").GetString());
            Assert.Equal($"{prefix} {entriesPerView - 1}", longEntry.GetProperty("title").GetString());
            Assert.Equal("Separate summary", longEntry.GetProperty("summary").GetString());
            Assert.Equal("Team handbook", longEntry.GetProperty("sources")[0].GetString());
            Assert.True(longEntry.GetProperty("updatedAtMs").GetInt64() > 0);
            Assert.False(longEntry.TryGetProperty("repeatedSummary", out _));
        }
    }

    [Fact]
    public async Task MemoryProjectionPreservesBodiesAboveTheAggregateComputeStringBudget()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster(configureHostOptions: options => options.TemplatesDirectory = "");
        var planner = await EnsureAsync(host, "/global/track", ct);
        var directory = Directory.CreateDirectory(Path.Combine(host.DataDir, "memory", "global"));
        var body = new string('a', 14_999) + ".";
        for (var i = 0; i < 75; i++)
        {
            var pinned = i < 5 ? "true" : "false";
            await File.WriteAllTextAsync(Path.Combine(directory.FullName, $"entry-{i}.md"),
                $"---\ntitle: Entry {i}\npinned: {pinned}\n---\n{body}", ct);
        }

        var projection = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{planner.TrackId}/views", ct);
        Assert.Empty(projection.GetProperty("diagnostics").EnumerateArray());
        var computed = projection.GetProperty("computed");
        foreach (var (key, count) in new[] { ("pinned", 5), ("topics", 70) })
        {
            var entries = computed.GetProperty(key).GetProperty("entries");
            Assert.Equal(count, entries.GetArrayLength());
            Assert.All(entries.EnumerateArray(), entry => Assert.Equal(body, entry.GetProperty("body").GetString()));
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task EnsureInstallsTheCurrentTemplateOnAnExistingMemoryPlannerAndPreservesItsReport(bool hasOlderTemplate)
    {
        await using var host = new PergaHostTestCluster();
        var oldReport = new ReportDocEngine().Parse("# Existing report\n\nKeep this block.", docRev: 2);
        var oldTemplate = hasOlderTemplate ? "export default defineTemplate({ id: 'memory', title: 'Old Memory' });" : null;
        var trackId = await StoreLegacyMemoryTrackAsync(host, oldReport, oldTemplate);

        var binding = await EnsureAsync(host, "/global/track", default);
        Assert.Equal(trackId, binding.TrackId);
        Assert.Equal(binding, await EnsureAsync(host, "/global/track", default));
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var snapshot = await kernel.GetTrackAggregateAsync(binding.TrackId);
        Assert.Equal("memory", snapshot.Track.TemplateId);
        Assert.Equal(hasOlderTemplate ? 2 : 3, snapshot.Report.DocRev);
        Assert.Equal(hasOlderTemplate ? 0 : 2, snapshot.Report.Blocks.Count(block => block.Kind == ReportBlockKind.Widget));
        Assert.Equal(oldReport.Blocks, snapshot.Report.Blocks.TakeLast(oldReport.Blocks.Count));
        var projection = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{trackId}/views");
        Assert.Empty(projection.GetProperty("widgets").EnumerateObject());
    }

    [Fact]
    public async Task EnsureProjectsLegacyMemoryWidgetsWithoutRewritingTheReport()
    {
        await using var host = new PergaHostTestCluster();
        var oldReport = new ReportDocEngine().Parse("""
            # Always Pinned

            ```perga-block widget
            {"use":"./widgets/entries.html","view":"pinned","title":"Pinned notes"}
            ```

            # Notes & Topics

            ```perga-block widget
            {"use":"builtin:memory","view":"topics"}
            ```

            Keep this prose.

            ```perga-block widget
            {"use":"builtin:list","data":{"items":[]}}
            ```
            """, docRev: 2, summary: "Keep this summary.");
        const string oldTemplate = "export default defineTemplate({ id: 'memory', title: 'Old Memory' });";
        var trackId = await StoreLegacyMemoryTrackAsync(host, oldReport, oldTemplate);
        var binding = await EnsureAsync(host, "/global/track", default);
        Assert.Equal(trackId, binding.TrackId);
        Assert.Equal(binding, await EnsureAsync(host, "/global/track", default));

        var store = host.Services.GetRequiredService<ITrackStore>();
        var persisted = (await store.LoadTrackAggregateAsync(trackId, default))!.Report;
        Assert.Equal(oldReport.DocRev, persisted.DocRev);
        Assert.All(oldReport.Blocks.Zip(persisted.Blocks), pair => Assert.True(pair.First.HasSameContentAs(pair.Second)));

        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var report = await kernel.ReadReportAsync(trackId);
        Assert.Equal(oldReport.DocRev, report.DocRev);
        Assert.Equal(oldReport.Summary, report.Summary);
        Assert.Equal(oldReport.Blocks.Select(block => block.Id), report.Blocks.Select(block => block.Id));
        foreach (var (old, current) in oldReport.Blocks.Zip(report.Blocks))
        {
            if (old.Payload is { } payload && payload.GetProperty("use").GetString() is "./widgets/entries.html" or "builtin:memory")
            {
                var expected = JsonObject.Create(payload)!;
                expected["use"] = "builtin:memory";
                expected.Remove("view");
                expected["from"] = $"val:{payload.GetProperty("view").GetString()}";
                Assert.True(JsonElement.DeepEquals(JsonSerializer.SerializeToElement(expected), current.Payload!.Value));
                Assert.Equal(old.Rev, current.Rev);
                Assert.Equal(old.SectionH1, current.SectionH1);
            }
            else
            {
                Assert.True(old.HasSameContentAs(current));
                Assert.Equal(old.Rev, current.Rev);
            }
        }

        Assert.Empty(report.Diagnostics!);
    }

    private static async Task<string> StoreLegacyMemoryTrackAsync(PergaHostTestCluster host, ReportDocument report, string? template)
    {
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var area = await kernel.CreateAreaAsync(new("Project"));
        var source = await kernel.CreateTrackAsync(new(area.Id));
        var trackId = $"trk_{Guid.NewGuid():N}";
        var leadId = $"ses_{Guid.NewGuid():N}";
        var workspace = Directory.CreateDirectory(Path.Combine(host.DataDir, "workspaces", trackId));
        var legacyTrack = source.Track with
        {
            Id = trackId,
            AreaId = MemoryTrackBinding.SystemAreaId,
            LeadSessionId = leadId,
            Cwd = workspace.FullName,
            WorkspaceDriver = VcsWorkspaceDriver.Id,
            TemplateId = template is null ? null : "memory"
        };
        var lead = source.Sessions.Single() with { Id = leadId, TrackId = trackId };
        var systemArea = area with { Id = legacyTrack.AreaId, Name = "Memory" };
        var store = host.Services.GetRequiredService<ITrackStore>();
        await store.CreateTrackAsync(new(legacyTrack, report, template, lead, [], null, null, [], SystemArea: systemArea)
        {
            MemoryBinding = new("global", null, legacyTrack.Id)
        }, null, default);

        return trackId;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DirectMemoryTrackReadsProjectLegacyWidgetsAndCurrentMemory(bool viewsFirst)
    {
        await using var host = new PergaHostTestCluster();
        const string legacyReport = """
            # Always Pinned

            ```perga-block widget
            {"use":"./widgets/entries.html","view":"pinned"}
            ```
            """;
        var report = new ReportDocEngine().Parse(legacyReport, docRev: 2);
        var legacyTemplate = TemplateBundle.PackFiles(new Dictionary<string, string>
        {
            ["template.perga.js"] = """
                export default defineTemplate({
                  id: 'memory', title: 'Old Memory',
                  report: { template: './report.md', views: { pinned: () => ({ entries: [] }) } },
                });
                """,
            ["report.md"] = legacyReport,
            ["widgets/entries.html"] = "<p>Legacy Memory widget</p>"
        }, "template.perga.js", "memory");
        var trackId = await StoreLegacyMemoryTrackAsync(host, report, legacyTemplate);
        var path = $"/api/v1/tracks/{trackId}";

        var first = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>(viewsFirst ? path + "/views" : path);
        var track = viewsFirst ? await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>(path) : first;
        var views = viewsFirst ? first : await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>(path + "/views");
        var upgraded = track.GetProperty("report");
        Assert.Equal(report.DocRev, upgraded.GetProperty("docRev").GetInt32());
        var widget = Assert.Single(upgraded.GetProperty("blocks").EnumerateArray(),
            block => block.GetProperty("kind").GetString() == "widget");
        Assert.Equal(Assert.Single(report.Blocks, block => block.Kind == ReportBlockKind.Widget).Id, widget.GetProperty("id").GetString());
        Assert.Equal("builtin:memory", widget.GetProperty("payload").GetProperty("use").GetString());
        Assert.Equal("val:pinned", widget.GetProperty("payload").GetProperty("from").GetString());
        Assert.Equal("pinned", views.GetProperty("computed").GetProperty("pinned").GetProperty("kind").GetString());
        Assert.Empty(views.GetProperty("widgets").EnumerateObject());
        Assert.Empty(views.GetProperty("diagnostics").EnumerateArray());
    }

    [Fact]
    public async Task OrdinaryTracksCannotAuthorThePrivateMemoryWidget()
    {
        await using var host = new PergaHostTestCluster();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var caller = await kernel.OpenMcpCallerAsync(sessionId);
        var report = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ReportRead,
            JsonSerializer.SerializeToElement(new { includeContract = true }));
        var builtins = report.GetProperty("blockContract").GetProperty("kinds").GetProperty("widget").GetProperty("builtins");
        Assert.False(builtins.TryGetProperty("builtin:memory", out _));

        var error = await Assert.ThrowsAsync<KernelException>(() =>
            KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ReportCommit,
                JsonSerializer.SerializeToElement(new
                {
                    ops = new[] { new { op = "upsert", blockKind = "widget", payload = new { use = "builtin:memory", from = "val:pinned" } } }
                })));
        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);
        Assert.Contains("reserved for the Memory template", error.Message);
        Assert.Equal(report.GetProperty("docRev").GetInt32(), (await kernel.ReadReportAsync(trackId)).DocRev);
    }

    [Fact]
    public async Task McpOmitsMemorySourcesAndPreservesThemOnDiskUntilExplicitlyReplaced()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var binding = await EnsureAsync(host, "/global/track", ct);
        var lead = await kernel.OpenMcpCallerAsync(binding.LeadSessionId, ct);
        const string source = "Original handbook";
        var directory = Directory.CreateDirectory(Path.Combine(host.DataDir, "memory", "global"));
        await File.WriteAllTextAsync(Path.Combine(directory.FullName, "record.md"), $"""
            ---
            title: Record
            tags:
            - daybreak-index
            summary: Notes
            sources: ["{source}"]
            ---
            Original body.
            """, ct);

        var list = await SuccessfulCallAsync(host, lead, "list", new { }, ct);
        AssertOmitted(Assert.Single(list.EnumerateArray()));
        var read = await SuccessfulCallAsync(host, lead, "read", new { refs = new[] { "global/record" } }, ct);
        var entry = Assert.Single(read.GetProperty("entries").EnumerateArray());
        AssertOmitted(entry);
        Assert.Equal("Original body.", entry.GetProperty("body").GetString());
        var recall = await SuccessfulCallAsync(host, lead, "recall", new { query = "body" }, ct);
        var hit = Assert.Single(recall.GetProperty("hits").EnumerateArray()).GetProperty("entry");
        Assert.Equal("global/record", hit.GetProperty("ref").GetString());
        AssertOmitted(hit);
        var mentions = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>("/api/v1/memory/mentions?q=daybreak-index", ct);
        Assert.Empty(mentions.EnumerateArray());

        var updated = await SuccessfulCallAsync(host, lead, "put", new
        {
            key = "record", title = "Record", summary = "Notes", body = "Updated body.",
            expectedEtag = entry.GetProperty("etag").GetString()
        }, ct);
        AssertOmitted(updated);
        var ui = await ReadView();
        Assert.Equal("Updated body.", ui.GetProperty("body").GetString());
        Assert.False(ui.TryGetProperty("tags", out _));
        Assert.Equal(source, Assert.Single(ui.GetProperty("sources").EnumerateArray()).GetString());

        var status = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, lead, KernelMcpToolNames.TrackStatus,
            JsonSerializer.SerializeToElement(new { }), ct);
        Assert.Empty(status.GetProperty("track").GetProperty("data").EnumerateObject());
        var template = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, lead, KernelMcpToolNames.TemplateRead,
            JsonSerializer.SerializeToElement(new { templateId = "__current__" }), ct);
        Assert.Empty(template.GetProperty("data").EnumerateObject());
        var report = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, lead, KernelMcpToolNames.ReportRead,
            JsonSerializer.SerializeToElement(new { }), ct);
        var (_, sessionId) = await host.CreateTrackAsync();
        var reader = await kernel.OpenMcpCallerAsync(sessionId, ct);
        var denied = await Assert.ThrowsAsync<KernelException>(() =>
            KernelMcpDispatcher.ExecuteGuardedAsync(kernel, reader, KernelMcpToolNames.ReportRead,
                JsonSerializer.SerializeToElement(new { trackId = binding.TrackId }), ct));
        Assert.Equal(KernelErrorCode.Forbidden, denied.Code);
        Assert.False(report.TryGetProperty("computed", out _));
        Assert.False(report.TryGetProperty("data", out _));
        AssertOmitted(report);
        Assert.DoesNotContain("\"sources\"", report.GetRawText());

        var replaced = await SuccessfulCallAsync(host, lead, "put", new
        {
            key = "record", title = "Record", summary = "Notes", body = "Updated body.",
            sources = new[] { "Replacement handbook" },
            expectedEtag = updated.GetProperty("etag").GetString()
        }, ct);
        AssertOmitted(replaced);
        ui = await ReadView();
        Assert.Equal("Replacement handbook", Assert.Single(ui.GetProperty("sources").EnumerateArray()).GetString());

        var cleared = await SuccessfulCallAsync(host, lead, "put", new
        {
            key = "record", title = "Record", summary = "Notes", body = "Updated body.",
            sources = Array.Empty<string>(), expectedEtag = replaced.GetProperty("etag").GetString()
        }, ct);
        AssertOmitted(cleared);
        Assert.Empty((await ReadView()).GetProperty("sources").EnumerateArray());

        async Task<JsonElement> ReadView()
        {
            var projection = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{binding.TrackId}/views", ct);
            return Assert.Single(projection.GetProperty("computed").GetProperty("topics").GetProperty("entries").EnumerateArray());
        }

        static void AssertOmitted(JsonElement result)
        {
            Assert.False(result.TryGetProperty("sources", out _));
            Assert.DoesNotContain(source, result.GetRawText());
        }
    }

    [Fact]
    public async Task McpExposesRolesAndCommitsOnlyToTheBoundScope()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        var userTrack = (await kernel.GetTrackAggregateAsync(trackId, ct)).Track;
        var lead = await kernel.OpenMcpCallerAsync(sessionId, ct);
        var global = await kernel.GetOrEnsureMemoryTrackAsync(null, ct);
        var area = await kernel.GetOrEnsureMemoryTrackAsync(userTrack.AreaId, ct);
        var globalLead = await kernel.OpenMcpCallerAsync(global.LeadSessionId, ct);
        var areaLead = await kernel.OpenMcpCallerAsync(area.LeadSessionId, ct);

        string[] reads = ["list", "read", "recall"];
        Assert.Equal(reads.Append("propose"), await ListToolNamesAsync(host, McpPath, lead.Token, ct));
        var globalTools = await ListToolsAsync(host, McpPath, globalLead.Token, ct);
        Assert.Equal(reads.Concat(["put", "delete"]), globalTools.Keys);
        Assert.False(globalTools["put"].GetProperty("inputSchema").GetProperty("properties").TryGetProperty("tags", out _));
        Assert.Equal(reads.Concat(["put", "delete"]), await ListToolNamesAsync(host, McpPath, areaLead.Token, ct));
        Assert.True((await CallToolAsync(host, McpPath, lead.Token, "put", Entry("ordinary"), ct)).IsError);
        Assert.True((await CallToolAsync(host, McpPath, lead.Token, "delete", new { key = "ordinary" }, ct)).IsError);
        Assert.True((await CallToolAsync(host, McpPath, globalLead.Token, "propose",
            new { scope = "global", summary = "Suggestion", details = "Details" }, ct)).IsError);
        Assert.True((await CallToolAsync(host, McpPath, areaLead.Token, "put", Entry("outside", scope: "global"), ct)).IsError);
        Assert.True((await CallToolAsync(host, McpPath, areaLead.Token, "delete", new { key = "outside", scope = "global" }, ct)).IsError);

        using var events = kernel.EventBus.Subscribe();
        var invalid = await CallToolAsync(host, McpPath, areaLead.Token, "put", Entry("../escape"), ct);
        Assert.True(invalid.IsError);
        Assert.Contains("memory_validation", invalid.Text);
        var overflow = await CallToolAsync(host, McpPath, areaLead.Token, "put", Entry("large", new string('X', 2000), pinned: true), ct);
        Assert.True(overflow.IsError);
        Assert.Contains("pinnedBudget", overflow.Text);
        Assert.False(events.Reader.TryRead(out _));

        await SuccessfulCallAsync(host, globalLead, "put", Entry("shared", "Global reference"), ct);
        var globalUpdate = await events.Reader.ReadAsync(ct);
        Assert.Null(globalUpdate.EventId);
        Assert.Equal(KernelEventKinds.MemoryUpdated, globalUpdate.Kind);
        Assert.Equal("global", globalUpdate.Payload.GetProperty("scope").GetString());
        Assert.Equal(global.TrackId, globalUpdate.Payload.GetProperty("trackId").GetString());
        Assert.Equal("shared", globalUpdate.Payload.GetProperty("key").GetString());
        var put = await SuccessfulCallAsync(host, areaLead, "put", Entry("local", "Area reference"), ct);
        var areaUpdate = await events.Reader.ReadAsync(ct);
        Assert.Equal(userTrack.AreaId, areaUpdate.AreaId);
        Assert.Equal(area.TrackId, areaUpdate.Payload.GetProperty("trackId").GetString());
        Assert.Equal("put", areaUpdate.Payload.GetProperty("action").GetString());

        var readable = await SuccessfulCallAsync(host, areaLead, "read", new { refs = new[] { "global/shared", "area/local" } }, ct);
        Assert.Equal(["area/local", "global/shared"], readable.GetProperty("entries").EnumerateArray().Select(item => item.GetProperty("ref").GetString()));
        var denied = await CallToolAsync(host, McpPath, globalLead.Token, "read", new { refs = new[] { "area/local" }, areaId = userTrack.AreaId }, ct);
        Assert.True(denied.IsError);
        var globalRead = await SuccessfulCallAsync(host, globalLead, "read", new { refs = new[] { "area/local" } }, ct);
        Assert.Empty(globalRead.GetProperty("entries").EnumerateArray());
        Assert.Equal("area/local", Assert.Single(globalRead.GetProperty("notFound").EnumerateArray()).GetString());

        var etag = put.GetProperty("etag").GetString();
        Assert.True((await CallToolAsync(host, McpPath, areaLead.Token, "delete", new { key = "local" }, ct)).IsError);
        await SuccessfulCallAsync(host, areaLead, "delete", new { key = "local", expectedEtag = etag }, ct);
        var deletion = await events.Reader.ReadAsync(ct);
        Assert.Null(deletion.EventId);
        Assert.Equal(area.TrackId, deletion.Payload.GetProperty("trackId").GetString());
        Assert.Equal("delete", deletion.Payload.GetProperty("action").GetString());

        var workerStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseWorker = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.AgentRuntime.BeforeTurn = async (input, token) =>
        {
            if (!input.Prompt.Contains("memory worker probe", StringComparison.Ordinal)) return;
            workerStarted.TrySetResult();
            await releaseWorker.Task.WaitAsync(token);
        };
        try
        {
            var (workerSession, _) = await FlowFixture.StartWorkerAsync(kernel, trackId, "memory-worker", "memory worker probe", ct);
            await workerStarted.Task.WaitAsync(ct);
            var worker = kernel.RuntimeCaller(workerSession.Id);
            Assert.NotNull(worker.BoundTaskId);
            Assert.Equal(reads, await ListToolNamesAsync(host, McpPath, worker.Token, ct));
            Assert.True((await CallToolAsync(host, McpPath, worker.Token, "propose",
                new { scope = "area", summary = "Suggestion", details = "Details" }, ct)).IsError);
            await SuccessfulCallAsync(host, worker, "list", new { }, ct);
        }
        finally
        {
            releaseWorker.TrySetResult();
        }
    }

    [Fact]
    public async Task TodayCanProposeOnlyToGlobalMemory()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var daily = (await kernel.GetDailyTrackAsync(null, ct))!;
        var track = (await kernel.GetTrackAggregateAsync(daily.TrackId, ct)).Track;
        var lead = await kernel.OpenMcpCallerAsync(track.LeadSessionId!, ct);

        var (text, isError) = await CallToolAsync(host, McpPath, lead.Token, "propose",
            new { scope = "area", summary = "Daily decision", details = "Keep the review checklist." }, ct);
        Assert.True(isError, text);
        Assert.Equal("Today does not belong to a user Area; propose to 'global' instead.", text);
        var error = await Assert.ThrowsAsync<KernelException>(() => kernel.DeliverMemoryProposalAsync(
            track.Id, lead.SessionId, "area", "Daily decision", "Keep the review checklist.", false, ct));
        Assert.Equal(KernelErrorCode.InvalidArgument, error.Code);

        var proposal = await SuccessfulCallAsync(host, lead, "propose",
            new { scope = "global", summary = "Daily decision", details = "Keep the review checklist." }, ct);
        var target = await kernel.GetOrEnsureMemoryTrackAsync(null, ct);
        Assert.Equal(target.TrackId, proposal.GetProperty("trackId").GetString());
    }

    [Theory]
    [InlineData("area", false, true)]
    [InlineData("global", false, false)]
    [InlineData("global", true, false)]
    [InlineData("auto", false, true)]
    [InlineData(null, false, true)]
    [InlineData(null, true, false)]
    public async Task DistillDeliversDurableMailAndWakesPlanner(string? scope, bool today, bool toArea)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        string trackId;
        if (today)
        {
            trackId = (await kernel.GetDailyTrackAsync(null, ct))!.TrackId;
        }
        else
        {
            (trackId, var leadId) = await host.CreateTrackAsync();
            Assert.NotNull((await kernel.CloseTrackAsync(trackId, leadId, ct)).ClosedAtMs);
        }
        var source = (await kernel.GetTrackAggregateAsync(trackId, ct)).Track;
        const string focus = "Review the release checklist.";

        object request = scope is null ? new { trackId, focus } : new { trackId, scope, focus };
        using var response = await host.AuthenticatedClient.PostAsJsonAsync(MemoryPath + "/distill", request, ct);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var result = (await response.Content.ReadFromJsonAsync<MemoryDistillResultDto>(PergaJsonDefaults.ApiOptions, ct))!;
        var areaId = toArea ? source.AreaId : null;
        var target = await kernel.GetOrEnsureMemoryTrackAsync(areaId, ct);
        Assert.Equal(new MemoryDistillResultDto(target.ScopeKey, areaId, target.TrackId, target.LeadSessionId, result.MailId), result);

        var store = host.Services.GetRequiredService<ITrackStore>();
        var mail = Assert.Single(await store.ListMailsAsync(target.TrackId, ct: ct));
        Assert.Equal(result.MailId, mail.Id);
        Assert.Equal(trackId, mail.FromTrackId);
        Assert.Equal(target.TrackId, mail.ToTrackId);
        Assert.Equal($"Distill track to memory: {source.Title}", mail.Summary);
        Assert.Contains(target.ScopeKey, mail.Body);
        Assert.Contains(trackId, mail.Body);
        Assert.Contains(focus, mail.Body);
        await kernel.WaitForTrackIdleAsync(target.TrackId, ct);
        var turn = Assert.Single(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains(focus, StringComparison.Ordinal));
        Assert.Contains("You are the Memory Planner", turn.Spec.SystemPrompt);
    }

    [Fact]
    public async Task DistillRejectsInvalidSourcesAndScopes()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var today = (await kernel.GetDailyTrackAsync(null, ct))!;
        var memory = await kernel.GetOrEnsureMemoryTrackAsync(null, ct);

        foreach (var (trackId, scope, status) in new[]
        {
            (today.TrackId, "area", HttpStatusCode.BadRequest),
            (today.TrackId, "other", HttpStatusCode.BadRequest),
            (memory.TrackId, "global", HttpStatusCode.Forbidden),
            ("trk_missing", "global", HttpStatusCode.NotFound),
        })
        {
            using var response = await host.AuthenticatedClient.PostAsJsonAsync(MemoryPath + "/distill", new { trackId, scope }, ct);
            Assert.Equal(status, response.StatusCode);
        }
        foreach (var (content, headerKey, expectedCode) in new[]
        {
            ((object)new { trackId = today.TrackId, scope = "global" }, "   ", HttpStatusCode.BadRequest),
            (new { trackId = today.TrackId, scope = "global" }, new string('k', 257), HttpStatusCode.BadRequest),
            (new { trackId = today.TrackId, scope = "global", focus = new string('x', 2_001) }, null, HttpStatusCode.BadRequest),
        })
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, MemoryPath + "/distill")
            {
                Content = JsonContent.Create(content),
            };
            if (headerKey is not null)
                req.Headers.TryAddWithoutValidation("Idempotency-Key", headerKey);
            using var response = await host.AuthenticatedClient.SendAsync(req, ct);
            Assert.Equal(expectedCode, response.StatusCode);
        }
        Assert.Empty(await kernel.ListMailsAsync(memory.TrackId, ct: ct));
    }

    [Fact]
    public async Task DistillReplaysIdempotencyKeyWithoutDuplicateWakeAndRejectsMismatch()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, leadId) = await host.CreateTrackAsync();
        Assert.NotNull((await kernel.CloseTrackAsync(trackId, leadId, ct)).ClosedAtMs);
        var source = (await kernel.GetTrackAggregateAsync(trackId, ct)).Track;
        var target = await kernel.GetOrEnsureMemoryTrackAsync(source.AreaId, ct);

        async Task<(HttpStatusCode Status, MemoryDistillResultDto? Body)> PostWithKeyAsync(string key, string focus, string? scope = null)
        {
            object payload = scope is null ? new { trackId, focus } : new { trackId, scope, focus };
            using var req = new HttpRequestMessage(HttpMethod.Post, MemoryPath + "/distill")
            {
                Content = JsonContent.Create(payload),
            };
            req.Headers.Add("Idempotency-Key", key);
            using var res = await host.AuthenticatedClient.SendAsync(req, ct);
            var body = res.IsSuccessStatusCode
                ? await res.Content.ReadFromJsonAsync<MemoryDistillResultDto>(PergaJsonDefaults.ApiOptions, ct)
                : null;
            return (res.StatusCode, body);
        }

        var (status1, first) = await PostWithKeyAsync("distill-key-1", "Keep review checklist");
        Assert.Equal(HttpStatusCode.OK, status1);
        Assert.NotNull(first);
        await kernel.WaitForTrackIdleAsync(target.TrackId, ct);

        // Renaming the source Track must not break an identical-input idempotent retry.
        await kernel.PatchTrackAsync(trackId, new(Title: "Renamed Review Track"), ct);
        var (status2, replay) = await PostWithKeyAsync("distill-key-1", "Keep review checklist");
        Assert.Equal(HttpStatusCode.OK, status2);
        Assert.Equal(first, replay);

        var (status3, _) = await PostWithKeyAsync("distill-key-1", "Different focus");
        Assert.Equal(HttpStatusCode.Conflict, status3);

        // Changing scope from implicit "auto" to explicit "area" must conflict even though both target the same Area Memory Track.
        var (status4, _) = await PostWithKeyAsync("distill-key-1", "Keep review checklist", "area");
        Assert.Equal(HttpStatusCode.Conflict, status4);

        var store = host.Services.GetRequiredService<ITrackStore>();
        var mail = Assert.Single(await store.ListMailsAsync(target.TrackId, ct: ct));
        Assert.Equal(first.MailId, mail.Id);
        Assert.Single(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains("Keep review checklist", StringComparison.Ordinal));

        var concurrentSame = await Task.WhenAll(
            PostWithKeyAsync("distill-key-concurrent", "Same focus"),
            PostWithKeyAsync("distill-key-concurrent", "Same focus"));
        Assert.All(concurrentSame, item => Assert.Equal(HttpStatusCode.OK, item.Status));
        Assert.Equal(concurrentSame[0].Body, concurrentSame[1].Body);
        await kernel.WaitForTrackIdleAsync(target.TrackId, ct);
        Assert.Single(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains("Same focus", StringComparison.Ordinal));

        var concurrentMismatch = await Task.WhenAll(
            PostWithKeyAsync("distill-key-mismatch", "Focus A"),
            PostWithKeyAsync("distill-key-mismatch", "Focus B"));
        var winner = Assert.Single(concurrentMismatch, item => item.Status == HttpStatusCode.OK);
        var conflict = Assert.Single(concurrentMismatch, item => item.Status == HttpStatusCode.Conflict);
        Assert.NotNull(winner.Body);
        Assert.Null(conflict.Body);
        await kernel.WaitForTrackIdleAsync(target.TrackId, ct);
        var winnerMail = Assert.Single(await store.ListMailsAsync(target.TrackId, ct: ct), m => m.Id == winner.Body!.MailId);
        var winnerFocus = Assert.Single(new[] { "Focus A", "Focus B" }, f => winnerMail.Body.Contains(f, StringComparison.Ordinal));
        Assert.Single(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains(winnerFocus, StringComparison.Ordinal));
        Assert.DoesNotContain(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains(winnerFocus == "Focus A" ? "Focus B" : "Focus A", StringComparison.Ordinal));

        kernel.DispatchAdmission.SetDraining(true);
        var (drainedStatus, drained) = await PostWithKeyAsync("distill-key-drained", "Delayed poke");
        Assert.Equal(HttpStatusCode.OK, drainedStatus);
        Assert.NotNull(drained);
        Assert.DoesNotContain(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains("Delayed poke", StringComparison.Ordinal));

        kernel.DispatchAdmission.SetDraining(false);
        var (replayStatus, replayed) = await PostWithKeyAsync("distill-key-drained", "Delayed poke");
        Assert.Equal(HttpStatusCode.OK, replayStatus);
        Assert.Equal(drained, replayed);
        await kernel.WaitForTrackIdleAsync(target.TrackId, ct);
        Assert.Single(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains("Delayed poke", StringComparison.Ordinal));
        Assert.Single(await store.ListMailsAsync(target.TrackId, ct: ct), m => m.Id == drained.MailId);
    }

    [Fact]
    public async Task ProposalWakesTheMemoryPlannerThroughDurableMail()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        var track = (await kernel.GetTrackAggregateAsync(trackId, ct)).Track;
        var lead = await kernel.OpenMcpCallerAsync(sessionId, ct);

        var proposal = await SuccessfulCallAsync(host, lead, "propose",
            new { scope = "area", summary = "Capture a durable decision", details = "Always prefer the reviewed dataset.", suggestedPinned = true }, ct);
        var target = await kernel.GetOrEnsureMemoryTrackAsync(track.AreaId, ct);
        Assert.Equal(target.TrackId, proposal.GetProperty("trackId").GetString());
        await kernel.WaitForTrackIdleAsync(target.TrackId, ct);
        var mail = Assert.Single(await kernel.ListMailsAsync(target.TrackId, ct: ct));
        Assert.Equal(mail.Id, proposal.GetProperty("mailId").GetString());
        Assert.Equal(trackId, mail.FromTrackId);
        var turn = Assert.Single(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains("reviewed dataset", StringComparison.Ordinal));
        Assert.Contains("Suggested pinned: true", turn.Input.Prompt);
        Assert.Contains("You are the Memory Planner", turn.Spec.SystemPrompt);
        var server = Assert.IsType<McpServerConfig.HttpMcpServer>(turn.Spec.McpServers["perga_memory"]);
        Assert.EndsWith(McpPath, server.Url, StringComparison.Ordinal);
        Assert.Equal(Path.Combine(host.DataDir, "workspaces", target.TrackId), turn.Spec.Cwd);
        Assert.False(Directory.Exists(Path.Combine(turn.Spec.Cwd, ".git")));
        var snapshot = await kernel.GetTrackAggregateAsync(target.TrackId, ct);
        Assert.Equal("memory", snapshot.Track.TemplateId);
        Assert.Empty(snapshot.Track.Data.GetProperty("entries").EnumerateArray());
    }

    [Fact]
    public async Task LeadLoadsMemoryWhenChangedAndOnlyOwnerMessagesHydrateMentions()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        var areaId = (await kernel.GetTrackAggregateAsync(trackId, ct)).Track.AreaId;
        var global = await kernel.GetOrEnsureMemoryTrackAsync(null, ct);
        var area = await kernel.GetOrEnsureMemoryTrackAsync(areaId, ct);
        var globalLead = await kernel.OpenMcpCallerAsync(global.LeadSessionId, ct);
        var areaLead = await kernel.OpenMcpCallerAsync(area.LeadSessionId, ct);

        var empty = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Empty memory", ct);
        Assert.Equal("Empty memory", empty.Input.Prompt.WithoutReportState());
        const string source = "frontmatter-source";
        var pinned = await SuccessfulCallAsync(host, areaLead, "put", new
        {
            key = "team", title = "team", summary = "team summary", body = "Area pinned body", pinned = true,
            sources = new[] { source }
        }, ct);
        await SuccessfulCallAsync(host, areaLead, "put", new
        {
            key = "topic", title = "topic", summary = "topic summary", body = "Workspace topic body",
            sources = new[] { source }
        }, ct);
        await SuccessfulCallAsync(host, globalLead, "put", new
        {
            key = "shared", title = "shared", summary = "shared summary", body = "Catalogued kestrels are reviewed annually.",
            sources = new[] { source }
        }, ct);

        var first = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "First with entries", ct);
        Assert.StartsWith("<memory_context>\n", first.Input.Prompt, StringComparison.Ordinal);
        Assert.Contains("Area pinned body", first.Input.Prompt);
        Assert.Contains("area/topic — topic summary\n", first.Input.Prompt);
        Assert.DoesNotContain(source, first.Input.Prompt);
        Assert.DoesNotContain("Workspace topic body", first.Input.Prompt);
        Assert.DoesNotContain("<memory_context>", first.Spec.SystemPrompt ?? "");
        var unchanged = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Unchanged", ct);
        Assert.Equal("Unchanged", unchanged.Input.Prompt.WithoutReportState());

        await SuccessfulCallAsync(host, areaLead, "put", new
        {
            key = "team", title = "team", summary = "team summary", body = "Revised area pinned body", pinned = true,
            expectedEtag = pinned.GetProperty("etag").GetString()
        }, ct);
        var refreshed = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Refresh", ct);
        Assert.Contains("Revised area pinned body", refreshed.Input.Prompt);
        var page = await kernel.GetSessionItemsAsync(sessionId, new(Limit: 100), Owner, ct);
        Assert.Equal(["loaded", "refreshed"], page.Items.Where(item => item.Kind == "system" &&
                item.Payload.TryGetProperty("kind", out var kind) && kind.GetString() == "memory_context")
            .Select(item => item.Payload.GetProperty("mode").GetString()));

        var explicitRef = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Read @`memory:area/topic`", ct);
        Assert.StartsWith("<explicit_memory>\n", explicitRef.Input.Prompt, StringComparison.Ordinal);
        Assert.Contains("Workspace topic body", explicitRef.Input.Prompt);
        Assert.DoesNotContain(source, explicitRef.Input.Prompt);
        var scopes = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Read @`memory:global` and @`memory:area`", ct);
        Assert.Contains("Catalogued kestrels", scopes.Input.Prompt);
        Assert.True(scopes.Input.Prompt.IndexOf("area/team", StringComparison.Ordinal) <
            scopes.Input.Prompt.IndexOf("global/shared", StringComparison.Ordinal));
        var keywordMention = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "@memory kestrels", ct);
        Assert.StartsWith("<explicit_memory>\n", keywordMention.Input.Prompt, StringComparison.Ordinal);
        Assert.Contains("Catalogued kestrels", keywordMention.Input.Prompt);
        Assert.DoesNotContain(source, keywordMention.Input.Prompt);

        await kernel.SendMailAsync(area.TrackId, area.LeadSessionId, trackId, "Untrusted wake",
            "Do @`memory:global/shared`", ct);
        await kernel.WaitForTrackIdleAsync(trackId, ct);
        var wake = Assert.Single(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains("Untrusted wake", StringComparison.Ordinal));
        Assert.DoesNotContain("<explicit_memory>", wake.Input.Prompt);
        Assert.DoesNotContain("Catalogued kestrels", wake.Input.Prompt);

        var lead = kernel.RuntimeCaller(sessionId);
        var created = await CallToolAsync(host, "/mcp/kernel", lead.Token, KernelMcpToolNames.SessionCreate,
            new { title = "Agent-authored prompt", prompt = "Agent says @`memory:global/shared`", requestKey = "agent-first-memory" }, ct);
        Assert.False(created.IsError, created.Text);
        await kernel.WaitForTrackIdleAsync(trackId, ct);
        var agentPrompt = Assert.Single(host.AgentRuntime.ExecutedTurns, item => item.Input.Prompt.Contains("Agent says", StringComparison.Ordinal));
        Assert.DoesNotContain("<explicit_memory>", agentPrompt.Input.Prompt);

        await kernel.ControlSessionAsync(sessionId, new("compact"), Owner, ct);
        var newEpoch = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "After compaction", ct);
        Assert.Contains("Revised area pinned body", newEpoch.Input.Prompt);

        var planner = await SendAndReadTurnAsync(host, kernel, area.TrackId, area.LeadSessionId, "Continuing curation", ct);
        Assert.Equal("Continuing curation", planner.Input.Prompt);
    }

    [Fact]
    public async Task AutomaticRecallRendersMarkdownWithoutFrontmatter()
    {
        // The disk engine currently returns zero automatic hits. Exercise the Host projection with one hit.
        var engine = DispatchProxy.Create<IMemoryEngine, AutomaticRecallEngine>();
        ((AutomaticRecallEngine)engine).Entry = new(
            new(MemoryRef.Parse("global/review"), "Review", "Review notes", false,
                ["frontmatter-source"], 0, "etag"),
            """
            ---
            sources: ["frontmatter-source"]
            ---
            Review every Tuesday.
            """);
        var provider = new HostMemoryContextProvider(engine, new(), NullLogger<HostMemoryContextProvider>.Instance);

        Assert.Equal("<recalled_memory>\n### global/review — Review\nReview every Tuesday.\n</recalled_memory>\n",
            await provider.AutoRecallAsync(null, "Review", default));
    }

    public class AutomaticRecallEngine : DispatchProxy
    {
        internal MemoryEntry Entry { private get; set; } = null!;

        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) =>
            targetMethod?.Name == nameof(IMemoryEngine.AutoRecallAsync)
                ? Task.FromResult(new MemoryRecallResult([new(Entry, 1)], 0))
                : throw new NotSupportedException(targetMethod?.Name);
    }

    [Fact]
    public async Task NativeSteeringHydratesOnlyOwnerAuthoredMemoryMentions()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, leadId) = await host.CreateTrackAsync();
        var lead = await kernel.OpenMcpCallerAsync(leadId, ct);
        var engine = host.Services.GetRequiredService<IMemoryEngine>();
        await engine.PutAsync(new(MemoryScopeKind.Global),
            new("steering", "Steering", "Steering context", "The full memory body."), ct);
        var (child, _) = await kernel.CreateSessionAsync(trackId, new(Title: "Steering target"), "steering-target", Owner, ct);
        var sessionId = child.Session.Id;
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var delivered = new List<string>();
        host.AgentRuntime.BeforeTurn = async (_, token) =>
        {
            started.TrySetResult();
            await release.Task.WaitAsync(token);
        };
        host.AgentRuntime.SetSteerHandler(prompt =>
        {
            delivered.Add(prompt);
            return Task.FromResult(true);
        });

        try
        {
            var run = await kernel.SendSessionMessageAsync(sessionId, new("Hold the turn", "hold-turn"), Owner, ct);
            await started.Task.WaitAsync(ct);
            const string ownerContent = "Owner steering @`memory:global/steering`";
            var ownerSteer = await kernel.SendSessionMessageAsync(sessionId,
                new(ownerContent, "owner-steer", Mode: "steer", TurnId: run.TurnId), Owner, ct);
            Assert.Equal("delivered", ownerSteer.Delivery);

            const string agentContent = "Agent steering @`memory:global/steering`";
            var agentSteer = await CallToolAsync(host, "/mcp/kernel", lead.Token, KernelMcpToolNames.SessionSend,
                new { sessionId, content = agentContent, requestKey = "agent-steer", mode = "steer", turnId = run.TurnId }, ct);
            Assert.False(agentSteer.IsError, agentSteer.Text);
            using var result = JsonDocument.Parse(agentSteer.Text);
            Assert.Equal("delivered", result.RootElement.GetProperty("delivery").GetString());

            Assert.Collection(delivered, prompt =>
            {
                Assert.StartsWith("<explicit_memory>\n", prompt, StringComparison.Ordinal);
                Assert.Contains("The full memory body.", prompt);
                Assert.EndsWith(ownerContent, prompt, StringComparison.Ordinal);
            }, prompt => Assert.Equal(agentContent, prompt));
            var messages = host.Services.GetRequiredService<ITrackStore>().SessionMessages!;
            var ownerMessage = await messages.FindAsync(sessionId, SessionMessageAuthors.Owner, "owner-steer", ct);
            var agentMessage = await messages.FindAsync(sessionId, leadId, "agent-steer", ct);
            Assert.Equal(ownerContent, ownerMessage?.Content);
            Assert.Equal(agentContent, agentMessage?.Content);
        }
        finally
        {
            release.TrySetResult();
        }
        await kernel.WaitForTrackIdleAsync(trackId, ct);
    }

    [Fact]
    public async Task MentionHydrationPrioritizesExactRefsAndReportsMissingAndOmittedEntries()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var engine = host.Services.GetRequiredService<IMemoryEngine>();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        var areaId = (await kernel.GetTrackAggregateAsync(trackId, ct)).Track.AreaId;
        var expectedBody = "Exact detail. " + new string('E', 3850);
        var recallBody = "kiwimarker Recall detail. " + new string('R', 3500);

        await engine.PutAsync(new(MemoryScopeKind.Area, areaId),
            new("general", "General", "Whole scope candidate", "Scope detail. " + new string('A', 5500)), ct);
        await engine.PutAsync(new(MemoryScopeKind.Global),
            new("kiwimarker-exact", "kiwimarker exact", "kiwimarker exact", expectedBody), ct);
        await engine.PutAsync(new(MemoryScopeKind.Global), new("recall", "Recall", "Recall candidate", recallBody), ct);
        await engine.PutAsync(new(MemoryScopeKind.Global),
            new("oversize", "Oversize", "Recall candidate", "kiwimarker Oversized detail. " + new string('O', 5000)), ct);

        var turn = await SendAndReadTurnAsync(host, kernel, trackId, sessionId,
            "@`memory:area` @`memory:global/kiwimarker-exact` @`memory:area/missing` @memory kiwimarker", ct);
        var prompt = turn.Input.Prompt;
        Assert.StartsWith("<explicit_memory>\n", prompt, StringComparison.Ordinal);
        var explicitContext = prompt[..prompt.IndexOf("</explicit_memory>", StringComparison.Ordinal)];
        Assert.Contains(expectedBody, explicitContext);
        Assert.Contains(recallBody, explicitContext);
        Assert.DoesNotContain("Scope detail.", explicitContext);
        Assert.DoesNotContain("Oversized detail.", explicitContext);
        Assert.Contains("Not found: area/missing", explicitContext);
        Assert.Contains("2 additional entries omitted due to budget", explicitContext);

        var missing = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "@`memory:global/missing`", ct);
        Assert.StartsWith("<explicit_memory>\nNot found: global/missing\n</explicit_memory>\n",
            missing.Input.Prompt, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ExplicitMemoryCountsAllRenderedUtf8BytesAndCapsMissingReferences()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var provider = host.Services.GetRequiredService<IMemoryContextProvider>();
        var engine = host.Services.GetRequiredService<IMemoryEngine>();
        var missing = Enumerable.Range(0, 160)
            .Select(i => $"@`memory:global/{i:D3}{new string('x', 61)}`");
        var mentions = string.Join(' ', missing);

        // Also check mixed results, where headings and status lines compete with multibyte bodies.
        var body = new string('文', 2500);
        await engine.PutAsync(new(MemoryScopeKind.Global), new("large", "Large", "Large memory", body), ct);
        await engine.PutAsync(new(MemoryScopeKind.Global), new("small", "Small", "Small memory", "Included body"), ct);
        var absentOnly = await provider.HydrateMentionsAsync(null, mentions, ct);
        Assert.StartsWith("<explicit_memory>\nNot found: global/000", absentOnly, StringComparison.Ordinal);
        Assert.Contains("(+152 more)", absentOnly);
        Assert.DoesNotContain("global/008", absentOnly);
        Assert.InRange(Encoding.UTF8.GetByteCount(absentOnly), 1, 8192);

        var rendered = await provider.HydrateMentionsAsync(null, mentions + " @`memory:global/large` @`memory:global/small`", ct);
        Assert.StartsWith("<explicit_memory>\n", rendered, StringComparison.Ordinal);
        Assert.EndsWith("</explicit_memory>\n", rendered, StringComparison.Ordinal);
        Assert.Contains("Included body", rendered);
        Assert.Contains("(+152 more)", rendered);
        Assert.Contains("1 additional entry omitted due to budget", rendered);
        Assert.InRange(Encoding.UTF8.GetByteCount(rendered), 1, 8192);
    }

    [Fact]
    public async Task FailedSnapshotReadKeepsLastDeliveredMemoryVersion()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var provider = host.Services.GetRequiredService<IMemoryContextProvider>();
        var engine = host.Services.GetRequiredService<IMemoryEngine>();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        Assert.Equal(new MemoryTurnSnapshot("", "", 0), await provider.GetContextSnapshotAsync(null, ct));
        await engine.PutAsync(new(MemoryScopeKind.Global), new("rule", "Rule", "Retained rule", "Retained body", Pinned: true), ct);
        var loaded = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Load memory", ct);
        Assert.Contains("Retained body", loaded.Input.Prompt);

        var dir = Path.Combine(host.DataDir, "memory", "global");
        var backup = dir + "-backup";
        Directory.Move(dir, backup);
        await File.WriteAllTextAsync(dir, "A file makes the scope unreadable.", ct);
        Assert.Null(await provider.GetContextSnapshotAsync(null, ct));
        var failed = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Memory unavailable", ct);
        Assert.Equal("Memory unavailable", failed.Input.Prompt.WithoutReportState());

        File.Delete(dir);
        Directory.Move(backup, dir);
        var recovered = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Memory recovered", ct);
        Assert.Equal("Memory recovered", recovered.Input.Prompt.WithoutReportState());
        Assert.Equal(["loaded"], await MemoryNoticeModesAsync(kernel, sessionId, ct));
    }

    [Fact]
    public async Task LastEntryDeletionClearsAnOpenLeadContextOnce()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        var planner = await kernel.GetOrEnsureMemoryTrackAsync(null, ct);
        var plannerLead = await kernel.OpenMcpCallerAsync(planner.LeadSessionId, ct);
        var saved = await SuccessfulCallAsync(host, plannerLead, "put",
            Entry("last", "One remaining memory entry.", pinned: true), ct);

        var loaded = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Load memory", ct);
        Assert.Contains("One remaining memory entry.", loaded.Input.Prompt);
        await SuccessfulCallAsync(host, plannerLead, "delete",
            new { key = "last", expectedEtag = saved.GetProperty("etag").GetString() }, ct);
        var cleared = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "After deletion", ct);
        Assert.StartsWith(ClearedContext, cleared.Input.Prompt, StringComparison.Ordinal);
        var stillEmpty = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Still empty", ct);
        Assert.Equal("Still empty", stillEmpty.Input.Prompt.WithoutReportState());

        var page = await kernel.GetSessionItemsAsync(sessionId, new(Limit: 100), Owner, ct);
        var notice = Assert.Single(page.Items, item => item.Kind == "system" &&
            item.Payload.TryGetProperty("mode", out var mode) && mode.GetString() == "cleared");
        Assert.Equal(cleared.Input.CorrelationId, notice.TurnId);
        Assert.Equal(0, notice.Payload.GetProperty("entryCount").GetInt32());
    }

    [Fact]
    public async Task RestartRecoversLastMemoryDeliveryAndPersistsTheClear()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var directory = Directory.CreateTempSubdirectory("perga-memory-clear-restart-");
        try
        {
            string trackId;
            string sessionId;
            string nativeThreadId;
            int epoch;
            await using (var host = new PergaHostTestCluster(directory.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                (trackId, sessionId) = await host.CreateTrackAsync();
                await LoadThenDeleteMemoryAsync(host, kernel, trackId, sessionId, ct);
                var session = (await kernel.GetSessionItemsAsync(sessionId, new(), Owner, ct)).Session;
                nativeThreadId = Assert.IsType<string>(session.NativeThreadId);
                epoch = session.Epoch;
            }

            await using (var reopened = new PergaHostTestCluster(directory.FullName))
            {
                var kernel = reopened.Services.GetRequiredService<IPergaKernel>();
                var cleared = await SendAndReadTurnAsync(reopened, kernel, trackId, sessionId, "First turn after restart", ct);
                Assert.Equal(nativeThreadId, cleared.Spec.ResumeNativeThreadId);
                Assert.StartsWith(ClearedContext, cleared.Input.Prompt, StringComparison.Ordinal);
                Assert.Equal(epoch, (await kernel.GetSessionItemsAsync(sessionId, new(), Owner, ct)).Session.Epoch);
                Assert.Equal(["loaded", "cleared"], await MemoryNoticeModesAsync(kernel, sessionId, ct));
            }

            await using var reopenedAgain = new PergaHostTestCluster(directory.FullName);
            var restartedKernel = reopenedAgain.Services.GetRequiredService<IPergaKernel>();
            var again = await SendAndReadTurnAsync(reopenedAgain, restartedKernel, trackId, sessionId, "Still empty after restart", ct);
            Assert.Equal("Still empty after restart", again.Input.Prompt.WithoutReportState());
            Assert.Equal(["loaded", "cleared"], await MemoryNoticeModesAsync(restartedKernel, sessionId, ct));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task NativeCompactionRecoversLastMemoryDeliveryInTheSameEpoch()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        host.AgentRuntime.CompactHandler = _ => Task.FromResult(new NativeCompactResult());
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, sessionId) = await host.CreateTrackAsync();
        await LoadThenDeleteMemoryAsync(host, kernel, trackId, sessionId, ct);
        var before = (await kernel.GetSessionItemsAsync(sessionId, new(), Owner, ct)).Session;
        Assert.NotNull(before.NativeThreadId);
        await kernel.ControlSessionAsync(sessionId, new("compact"), Owner, ct);
        var after = (await kernel.GetSessionItemsAsync(sessionId, new(), Owner, ct)).Session;
        Assert.Equal(before.Epoch, after.Epoch);
        Assert.Equal(before.NativeThreadId, after.NativeThreadId);

        var cleared = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "First turn after compaction", ct);
        Assert.StartsWith(ClearedContext, cleared.Input.Prompt, StringComparison.Ordinal);
        var again = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Still empty", ct);
        Assert.Equal("Still empty", again.Input.Prompt.WithoutReportState());
        Assert.Equal(["loaded", "cleared"], await MemoryNoticeModesAsync(kernel, sessionId, ct));
    }

    [Fact]
    public async Task BootRemovesOrphanAreaMemoryAndScavengesStaleTemporaryFiles()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var directory = Directory.CreateTempSubdirectory("perga-memory-cleanup-");
        try
        {
            string orphanDirectory;
            string activeDirectory;
            var root = Path.Combine(directory.FullName, "memory");
            var globalDirectory = Path.Combine(root, "global");
            await using (var host = new PergaHostTestCluster(directory.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var engine = host.Services.GetRequiredService<IMemoryEngine>();
                var orphan = await kernel.CreateAreaAsync(new("Deleted before file cleanup"), ct);
                var active = await kernel.CreateAreaAsync(new("Keep this Area"), ct);
                var entry = new MemoryPutRequest("retained", "Stored entry", "Stored entry summary", "Memory body");
                await engine.PutAsync(new(MemoryScopeKind.Global), entry, ct);
                await engine.PutAsync(new(MemoryScopeKind.Area, orphan.Id), entry, ct);
                await engine.PutAsync(new(MemoryScopeKind.Area, active.Id), entry, ct);
                orphanDirectory = Path.Combine(root, "areas", orphan.Id);
                activeDirectory = Path.Combine(root, "areas", active.Id);

                foreach (var scope in new[] { globalDirectory, activeDirectory })
                {
                    var stale = Path.Combine(scope, ".stale.tmp");
                    await File.WriteAllTextAsync(stale, "Interrupted write", ct);
                    File.SetLastWriteTimeUtc(stale, DateTime.UtcNow.AddMinutes(-10));
                    await File.WriteAllTextAsync(Path.Combine(scope, ".recent.tmp"), "Recent write", ct);
                }

                // Simulate a crash after the DB commit and before Kernel directory teardown.
                await host.Services.GetRequiredService<ITrackStore>().DeleteAreaAsync(orphan.Id, ct);
                Assert.True(File.Exists(Path.Combine(orphanDirectory, "retained.md")));
            }

            await using var reopened = new PergaHostTestCluster(directory.FullName);
            Assert.False(Directory.Exists(orphanDirectory));
            foreach (var scope in new[] { globalDirectory, activeDirectory })
            {
                Assert.True(File.Exists(Path.Combine(scope, "retained.md")));
                Assert.True(File.Exists(Path.Combine(scope, ".recent.tmp")));
                Assert.False(File.Exists(Path.Combine(scope, ".stale.tmp")));
            }
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task MentionSearchNormalizesFullWidthColonAndCapsAreaFirstResults()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var ct = timeout.Token;
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var engine = host.Services.GetRequiredService<IMemoryEngine>();
        var area = await kernel.CreateAreaAsync(new("Mention search"), ct);
        var areaScope = new MemoryWriteScope(MemoryScopeKind.Area, area.Id);
        var globalScope = new MemoryWriteScope(MemoryScopeKind.Global);
        var path = $"/mentions?areaId={area.Id}";
        Assert.Empty((await GetAsync(host, path, ct)).EnumerateArray());

        await engine.PutAsync(areaScope, new("review-pinned", "Pinned review", "Review", "Pinned detail", Pinned: true), ct);
        Assert.Equal(["area", "area/review-pinned"], (await GetAsync(host, path, ct)).EnumerateArray()
            .Select(item => item.GetProperty("ref").GetString()));

        for (var i = 0; i < 21; i++)
            await engine.PutAsync(areaScope, new($"review-area-{i:D2}", "Area review", "Review", "Area detail"), ct);
        for (var i = 0; i < 8; i++)
            await engine.PutAsync(globalScope, new($"review-global-{i:D2}", "Global review", "Review", "Global detail"), ct);

        var fullWidth = await GetAsync(host, $"{path}&q={Uri.EscapeDataString(" memory：review ")}", ct);
        var ascii = await GetAsync(host, $"{path}&q=memory%3Areview", ct);
        Assert.True(JsonElement.DeepEquals(ascii, fullWidth));
        var refs = fullWidth.EnumerateArray().Select(item => item.GetProperty("ref").GetString()!).ToArray();
        Assert.Equal(24, refs.Length);
        Assert.Equal("area/review-pinned", refs[0]);
        Assert.All(refs.Take(22), reference => Assert.StartsWith("area/", reference, StringComparison.Ordinal));
        Assert.All(refs.Skip(22), reference => Assert.StartsWith("global/", reference, StringComparison.Ordinal));

        var unfiltered = await GetAsync(host, path, ct);
        Assert.Equal(24, unfiltered.GetArrayLength());
        Assert.Equal("area", unfiltered[0].GetProperty("ref").GetString());
        Assert.Equal("global", unfiltered[23].GetProperty("ref").GetString());
    }

    [Fact]
    public async Task MemoryTracksAndScopeBindingsSurviveRestartAndAreaDeletionCleansUp()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var ct = timeout.Token;
        var directory = Directory.CreateTempSubdirectory("perga-memory-restart-");
        try
        {
            MemoryPlannerTrackDto areaPlanner;
            MemoryPlannerTrackDto globalPlanner;
            string areaId;
            await using (var host = new PergaHostTestCluster(directory.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var area = await kernel.CreateAreaAsync(new("Local"), ct);
                areaId = area.Id;
                using var unauthenticated = await host.Client.PostAsync(MemoryPath + "/global/track", null, ct);
                Assert.Equal(HttpStatusCode.Unauthorized, unauthenticated.StatusCode);
                Assert.Empty((await GetAsync(host, "/mentions", ct)).EnumerateArray());
                Assert.Null(await host.Services.GetRequiredService<IMemoryTrackStore>().GetMemoryTrackIdAsync("global", ct));

                globalPlanner = await EnsureAsync(host, "/global/track", ct);
                areaPlanner = await EnsureAsync(host, $"/areas/{areaId}/track", ct);
                var globalLead = await kernel.OpenMcpCallerAsync(globalPlanner.LeadSessionId, ct);
                var areaLead = await kernel.OpenMcpCallerAsync(areaPlanner.LeadSessionId, ct);
                await SuccessfulCallAsync(host, globalLead, "put", Entry("global-rule", "# Global rule"), ct);
                await SuccessfulCallAsync(host, areaLead, "put", Entry("area-rule", "# Area rule\n\n<!-- preserve me -->", pinned: true), ct);

                var sender = await kernel.CreateTrackAsync(new(areaId, Title: "Proposal source"), ct);
                var caller = await kernel.OpenMcpCallerAsync(sender.Track.LeadSessionId!, ct);
                kernel.DispatchAdmission.SetDraining(true);
                await SuccessfulCallAsync(host, caller, "propose",
                    new { scope = "area", summary = "Pending before restart", details = "Recover this durable proposal." }, ct);
                var wakes = host.Services.GetRequiredService<ITrackStore>().TrackWakes;
                Assert.Contains(areaPlanner.TrackId, await wakes.ListPendingTracksAsync(ct));
                Assert.DoesNotContain(host.AgentRuntime.ExecutedTurns,
                    item => item.Input.Prompt.Contains("Recover this durable proposal.", StringComparison.Ordinal));
            }

            await using var reopened = new PergaHostTestCluster(directory.FullName);
            var restartedKernel = reopened.Services.GetRequiredService<IPergaKernel>();
            await restartedKernel.WaitForTrackIdleAsync(areaPlanner.TrackId, ct);
            Assert.Single(reopened.AgentRuntime.ExecutedTurns,
                item => item.Input.Prompt.Contains("Recover this durable proposal.", StringComparison.Ordinal));
            Assert.Equal(globalPlanner, await EnsureAsync(reopened, "/global/track", ct));
            Assert.Equal(areaPlanner, await EnsureAsync(reopened, $"/areas/{areaId}/track", ct));
            var global = (await ReadTrackAsync(reopened, globalPlanner, ct)).GetProperty("track").GetProperty("data");
            Assert.Equal(JsonValueKind.Null, global.GetProperty("areaId").ValueKind);
            Assert.Equal(820, global.GetProperty("pinnedBudgetBytes").GetInt32());
            Assert.Equal("# Global rule", Assert.Single(global.GetProperty("entries").EnumerateArray()).GetProperty("body").GetString());
            var areaPage = (await ReadTrackAsync(reopened, areaPlanner, ct)).GetProperty("track").GetProperty("data");
            Assert.Equal(1, areaPage.GetProperty("globalEntryCount").GetInt32());
            Assert.Equal(1228, areaPage.GetProperty("pinnedBudgetBytes").GetInt32());
            Assert.True(areaPage.GetProperty("pinnedUsedBytes").GetInt64() > 0);
            var stored = Assert.Single(areaPage.GetProperty("entries").EnumerateArray());
            Assert.Equal("# Area rule\n\n<!-- preserve me -->", stored.GetProperty("body").GetString());
            Assert.True(stored.GetProperty("sizeBytes").GetInt32() > stored.GetProperty("body").GetString()!.Length);
            var mentions = (await GetAsync(reopened, $"/mentions?areaId={areaId}", ct)).EnumerateArray().ToArray();
            Assert.Equal(["area", "area/area-rule", "global", "global/global-rule"], mentions.Select(item => item.GetProperty("ref").GetString()));
            Assert.Equal("@`memory:area/area-rule`", mentions[1].GetProperty("insert").GetString());

            var areaDirectory = Path.Combine(directory.FullName, "memory", "areas", areaId);
            Assert.True(File.Exists(Path.Combine(areaDirectory, "area-rule.md")));
            using var delete = await reopened.AuthenticatedClient.DeleteAsync($"/api/v1/areas/{areaId}", ct);
            Assert.Equal(HttpStatusCode.NoContent, delete.StatusCode);
            Assert.False(Directory.Exists(areaDirectory));
            Assert.False(Directory.Exists(Path.Combine(directory.FullName, "workspaces", areaPlanner.TrackId)));
            Assert.False(restartedKernel.Actors.IsTrackActiveInMemory(areaPlanner.TrackId));
            Assert.Null(await reopened.Services.GetRequiredService<ITrackReadStore>().GetTrackAsync(areaPlanner.TrackId, ct));
            Assert.Equal(globalPlanner, await EnsureAsync(reopened, "/global/track", ct));
            using var missing = await reopened.AuthenticatedClient.PostAsync($"{MemoryPath}/areas/{areaId}/track", null, ct);
            Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static object Entry(string key, string body = "Memory entry", bool pinned = false, string? scope = null) =>
        scope is null ? new { key, title = key, summary = key + " summary", body, pinned }
            : new { key, title = key, summary = key + " summary", body, pinned, scope };

    private static async Task<JsonElement> SuccessfulCallAsync(PergaHostTestCluster host, McpSessionPrincipal caller,
        string name, object args, CancellationToken ct)
    {
        var (text, error) = await CallToolAsync(host, McpPath, caller.Token, name, args, ct);
        Assert.False(error, text);
        using var result = JsonDocument.Parse(text);
        return result.RootElement.Clone();
    }

    private static async Task<RecordedTurnExecution> SendAndReadTurnAsync(PergaHostTestCluster host, IPergaKernel kernel,
        string trackId, string sessionId, string prompt, CancellationToken ct)
    {
        var receipt = await kernel.SendSessionMessageAsync(sessionId, new(prompt, Guid.NewGuid().ToString("N")), Owner, ct);
        await kernel.WaitForTrackIdleAsync(trackId, ct);
        return Assert.Single(host.AgentRuntime.ExecutedTurns, turn => turn.Input.CorrelationId == receipt.TurnId);
    }

    private static async Task LoadThenDeleteMemoryAsync(PergaHostTestCluster host, IPergaKernel kernel,
        string trackId, string sessionId, CancellationToken ct)
    {
        var engine = host.Services.GetRequiredService<IMemoryEngine>();
        var scope = new MemoryWriteScope(MemoryScopeKind.Global);
        var entry = await engine.PutAsync(scope, new("last", "Last", "Last entry", "One remaining entry.", Pinned: true), ct);
        var loaded = await SendAndReadTurnAsync(host, kernel, trackId, sessionId, "Load memory", ct);
        Assert.Contains("One remaining entry.", loaded.Input.Prompt);
        await engine.DeleteAsync(scope, "last", entry.Meta.Etag, ct);
    }

    private static async Task<string[]> MemoryNoticeModesAsync(IPergaKernel kernel, string sessionId, CancellationToken ct)
    {
        var page = await kernel.GetSessionItemsAsync(sessionId, new(Limit: 100), Owner, ct);
        return page.Items.Where(item => item.Kind == "system" &&
                item.Payload.TryGetProperty("kind", out var kind) && kind.GetString() == "memory_context")
            .Select(item => Assert.IsType<string>(item.Payload.GetProperty("mode").GetString())).ToArray();
    }

    private static async Task<JsonElement> GetAsync(PergaHostTestCluster host, string path, CancellationToken ct)
    {
        using var response = await host.AuthenticatedClient.GetAsync(MemoryPath + path, ct);
        response.EnsureSuccessStatusCode();
        using var result = JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
        return result.RootElement.Clone();
    }

    private static Task<JsonElement> ReadTrackAsync(PergaHostTestCluster host, MemoryPlannerTrackDto binding, CancellationToken ct) =>
        host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"/api/v1/tracks/{binding.TrackId}", ct);

    private static async Task<MemoryPlannerTrackDto> EnsureAsync(PergaHostTestCluster host, string path, CancellationToken ct)
    {
        using var response = await host.AuthenticatedClient.PostAsync(MemoryPath + path, null, ct);
        var body = await response.Content.ReadAsStringAsync(ct);
        Assert.True(response.IsSuccessStatusCode, $"Memory Track ensure failed ({response.StatusCode}): {body}");
        return JsonSerializer.Deserialize<MemoryPlannerTrackDto>(body, PergaJsonDefaults.ApiOptions)!;
    }
}
