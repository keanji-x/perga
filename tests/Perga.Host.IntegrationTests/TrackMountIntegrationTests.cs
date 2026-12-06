using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Host.Serialization;
using Perga.Kernel;
using Perga.Kernel.Mcp;

namespace Perga.Host.IntegrationTests;

[Collection("Template policy sandbox")]
public sealed class TrackMountIntegrationTests
{
    [Fact]
    public async Task DerivedMountsRoundTripOverHttpAndMcpAndExposeTransitivePublishers()
    {
        await using var host = new PergaHostTestCluster();
        var (hub, _) = await host.CreateTrackAsync();
        var (portfolio, _) = await host.CreateTrackAsync();
        var (overview, overviewLead) = await host.CreateTrackAsync();
        var client = host.AuthenticatedClient;
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var overviewUrl = $"/api/v1/tracks/{overview}";
        var portfolioUrl = $"/api/v1/tracks/{portfolio}";

        await PatchQuoteAsync(client, hub, 42);
        using var putData = await client.PutAsJsonAsync($"{portfolioUrl}/mounts",
            new { mounts = new[] { new { name = "price", sourceTrackId = hub, path = "quotes/0700.HK/last" } } });
        putData.EnsureSuccessStatusCode();
        var data = await putData.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("data", data.GetProperty("mounts")[0].GetProperty("source").GetString());
        Assert.Equal("data", data.GetProperty("resolved")[0].GetProperty("source").GetString());
        Assert.False(data.GetProperty("resolved")[0].TryGetProperty("computeRev", out _));

        using var compute = await client.PutAsJsonAsync($"{portfolioUrl}/compute", new TrackComputeRequest(
            "export default (_, kernel, inputs, refs) => ({ netTotalCny: refs.price * 10 });"));
        compute.EnsureSuccessStatusCode();
        var request = new { mounts = new[] { new { name = "net", sourceTrackId = portfolio, source = "val", path = "netTotalCny" } } };
        using var put = await client.PutAsJsonAsync($"{overviewUrl}/mounts", request);
        put.EnsureSuccessStatusCode();
        AssertDerivedMount(await put.Content.ReadFromJsonAsync<JsonElement>());
        AssertDerivedMount(await client.GetFromJsonAsync<JsonElement>($"{overviewUrl}/mounts"));

        var caller = await kernel.OpenMcpCallerAsync(overviewLead);
        AssertDerivedMount(await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.MountSet,
            JsonSerializer.SerializeToElement(request)));
        AssertDerivedMount(await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.MountList,
            JsonSerializer.SerializeToElement(new { })));
        await kernel.Actors.RemoveAndDisposeAsync(hub);
        await kernel.Actors.RemoveAndDisposeAsync(portfolio);

        var views = await client.GetFromJsonAsync<JsonElement>($"{overviewUrl}/views");
        Assert.Equal(new[] { hub, portfolio }.Order(StringComparer.Ordinal),
            views.GetProperty("sourceTrackIds").EnumerateArray().Select(id => id.GetString()));
        Assert.Equal(420, views.GetProperty("refs").GetProperty("net").GetInt32());
        Assert.Equal(1, views.GetProperty("mounts")[0].GetProperty("computeRev").GetInt64());
        Assert.False(kernel.Actors.TryGetActive(hub, out _));
        Assert.False(kernel.Actors.TryGetActive(portfolio, out _));

        var defaultMcp = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.MountSet,
            JsonSerializer.SerializeToElement(new { mounts = new[] { new { name = "quote", sourceTrackId = hub } } }));
        Assert.Equal("data", defaultMcp.GetProperty("mounts")[0].GetProperty("source").GetString());

        void AssertDerivedMount(JsonElement result)
        {
            var spec = Assert.Single(result.GetProperty("mounts").EnumerateArray());
            Assert.Equal("val", spec.GetProperty("source").GetString());
            Assert.Equal(portfolio, spec.GetProperty("sourceTrackId").GetString());
            var resolution = Assert.Single(result.GetProperty("resolved").EnumerateArray());
            Assert.Equal("ready", resolution.GetProperty("status").GetString());
            Assert.Equal("val", resolution.GetProperty("source").GetString());
            Assert.Equal(1, resolution.GetProperty("computeRev").GetInt64());
        }
    }

    [Fact]
    public async Task MountsAcceptThirtyTwoEntriesAndRejectInvalidReplacements()
    {
        await using var host = new PergaHostTestCluster();
        var (hub, _) = await host.CreateTrackAsync();
        var (consumer, _) = await host.CreateTrackAsync();
        var client = host.AuthenticatedClient;
        var url = $"/api/v1/tracks/{consumer}/mounts";
        var mounts = Enumerable.Range(1, 32).Select(i => new TrackMountInputDto($"mount{i}", hub)).ToArray();

        using var put = await client.PutAsJsonAsync(url, new TrackMountsRequest(mounts), PergaJsonDefaults.ApiOptions);
        put.EnsureSuccessStatusCode();
        var accepted = await put.Content.ReadFromJsonAsync<TrackMountsResult>(PergaJsonDefaults.ApiOptions);
        Assert.Equal(32, accepted!.Mounts.Count);

        TrackMountsRequest[] invalid =
        [
            new([.. mounts, new("extra", hub)]),
            new(null!),
            new([null!])
        ];
        foreach (var request in invalid)
        {
            using var rejected = await client.PutAsJsonAsync(url, request, PergaJsonDefaults.ApiOptions);
            Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
        }

        var stored = await client.GetFromJsonAsync<TrackMountsResult>(url, PergaJsonDefaults.ApiOptions);
        Assert.Equal(accepted.Mounts, stored!.Mounts);
    }

    [Fact]
    public async Task MountsRefreshFromDurableFactsAndSurviveRestartClosureAndDeletion()
    {
        var directory = Directory.CreateTempSubdirectory("perga-mount-host-");
        try
        {
            string hub;
            string hubLead;
            string child;
            string childUrl;
            TrackMountInputDto mount;
            await using (var host = new PergaHostTestCluster(explicitDataDir: directory.FullName))
            {
                (hub, hubLead) = await host.CreateTrackAsync();
                (child, var childLead) = await host.CreateTrackAsync();
                var client = host.AuthenticatedClient;
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                childUrl = $"/api/v1/tracks/{child}";
                mount = new("market", hub, "quotes/0700.HK");

                using var selfMount = await client.PutAsJsonAsync($"{childUrl}/mounts",
                    new TrackMountsRequest([mount with { SourceTrackId = child }]));
                Assert.Equal(HttpStatusCode.BadRequest, selfMount.StatusCode);
                var empty = await client.GetFromJsonAsync<TrackMountsResult>($"{childUrl}/mounts", PergaJsonDefaults.ApiOptions);
                Assert.Empty(empty!.Mounts);
                await PatchQuoteAsync(client, hub, 42);
                using var put = await client.PutAsJsonAsync($"{childUrl}/mounts", new TrackMountsRequest([mount]));
                put.EnsureSuccessStatusCode();
                var set = await put.Content.ReadFromJsonAsync<TrackMountsResult>(PergaJsonDefaults.ApiOptions);
                Assert.Equal(mount.ToSpec(), Assert.Single(set!.Mounts));
                Assert.Equal(TrackMountStatus.Ready, Assert.Single(set.Resolved).Status);

                var caller = await kernel.OpenMcpCallerAsync(childLead);
                var args = JsonSerializer.SerializeToElement(new { mounts = new[] { new { name = mount.Name, sourceTrackId = hub, path = mount.Path } } });
                var mcpSet = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.MountSet, args);
                Assert.Equal("ready", mcpSet.GetProperty("resolved")[0].GetProperty("status").GetString());
                var mcpList = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.MountList,
                    JsonSerializer.SerializeToElement(new { }));
                Assert.Equal(hub, mcpList.GetProperty("mounts")[0].GetProperty("sourceTrackId").GetString());

                const string code = "export default (data, kernel, inputs, refs) => ({ last: refs.market?.last ?? null });";
                using var compute = await client.PutAsJsonAsync($"{childUrl}/compute", new TrackComputeRequest(code));
                compute.EnsureSuccessStatusCode();
                Assert.Equal(42, (await compute.Content.ReadFromJsonAsync<TrackComputeResult>())!.Computed!.Value.GetProperty("last").GetInt32());
                AssertQuote(await client.GetFromJsonAsync<JsonElement>($"{childUrl}/views"), hub, 42, 1);
                await PatchQuoteAsync(client, hub, 61);
                await kernel.Actors.RemoveAndDisposeAsync(hub);
                var readCompute = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ComputeRead,
                    JsonSerializer.SerializeToElement(new { }));
                Assert.Equal(61, readCompute.GetProperty("computed").GetProperty("last").GetInt32());
                AssertQuote(await client.GetFromJsonAsync<JsonElement>($"{childUrl}/views"), hub, 61, 2);
                Assert.False(kernel.Actors.TryGetActive(hub, out _));
            }

            await using var restarted = new PergaHostTestCluster(explicitDataDir: directory.FullName);
            var reopened = restarted.AuthenticatedClient;
            var restartedKernel = restarted.Services.GetRequiredService<IPergaKernel>();
            var restored = await reopened.GetFromJsonAsync<TrackMountsResult>($"{childUrl}/mounts", PergaJsonDefaults.ApiOptions);
            Assert.Equal(mount.ToSpec(), Assert.Single(restored!.Mounts));
            AssertQuote(await reopened.GetFromJsonAsync<JsonElement>($"{childUrl}/views"), hub, 61, 2);

            await restartedKernel.CloseTrackAsync(hub, hubLead);
            AssertQuote(await reopened.GetFromJsonAsync<JsonElement>($"{childUrl}/views"), hub, 61, 2, closed: true);
            using var blocked = await reopened.PutAsJsonAsync($"/api/v1/tracks/{hub}/mounts", new TrackMountsRequest([]));
            Assert.Equal(HttpStatusCode.Conflict, blocked.StatusCode);
            await restartedKernel.DeleteTrackAsync(hub);
            var missing = await reopened.GetFromJsonAsync<JsonElement>($"{childUrl}/views");
            Assert.Equal(hub, missing.GetProperty("sourceTrackIds")[0].GetString());
            Assert.Equal("missing_track", missing.GetProperty("mounts")[0].GetProperty("status").GetString());
            Assert.Equal("$mount:market", missing.GetProperty("diagnostics")[0].GetProperty("view").GetString());
            Assert.False(missing.GetProperty("refs").TryGetProperty("market", out _));
            Assert.Equal(JsonValueKind.Null, missing.GetProperty("computed").GetProperty("last").ValueKind);
            Assert.Equal(0, missing.GetProperty("dataRev").GetInt64());

            using var clear = await reopened.PutAsJsonAsync($"{childUrl}/mounts", new TrackMountsRequest([]));
            clear.EnsureSuccessStatusCode();
            var cleared = await reopened.GetFromJsonAsync<JsonElement>($"{childUrl}/views");
            Assert.Empty(cleared.GetProperty("sourceTrackIds").EnumerateArray());
            Assert.Empty(cleared.GetProperty("mounts").EnumerateArray());
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static async Task PatchQuoteAsync(HttpClient client, string hub, int last)
    {
        using var patch = await client.PatchAsJsonAsync($"/api/v1/tracks/{hub}/data",
            new { quotes = new Dictionary<string, object> { ["0700.HK"] = new { last } } });
        patch.EnsureSuccessStatusCode();
    }

    private static void AssertQuote(JsonElement views, string hub, int quote, int revision, bool closed = false)
    {
        Assert.Equal(0, views.GetProperty("dataRev").GetInt64());
        Assert.Equal(quote, views.GetProperty("refs").GetProperty("market").GetProperty("last").GetInt32());
        Assert.Equal(quote, views.GetProperty("computed").GetProperty("last").GetInt32());
        Assert.Equal(hub, Assert.Single(views.GetProperty("sourceTrackIds").EnumerateArray()).GetString());
        var mount = Assert.Single(views.GetProperty("mounts").EnumerateArray());
        Assert.Equal("ready", mount.GetProperty("status").GetString());
        Assert.Equal(revision, mount.GetProperty("dataRev").GetInt32());
        Assert.Equal(closed, mount.GetProperty("sourceClosed").GetBoolean());
    }
}
