using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Perga.Contracts;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Kernel;
using Perga.Kernel.Mcp;

namespace Perga.Host.IntegrationTests;

[Collection("Template policy sandbox")]
public sealed class LiveReportIntegrationTests
{
    [Fact]
    public async Task ReportReadsAndCommitsDiagnoseUnresolvedLiveBindingsWithoutBlockingEdits()
    {
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, leadId) = await host.CreateTrackAsync();
        var (hubId, _) = await host.CreateTrackAsync();
        var url = $"/api/v1/tracks/{trackId}";
        var client = host.AuthenticatedClient;
        var caller = await kernel.OpenMcpCallerAsync(leadId);
        using var seed = await client.PatchAsJsonAsync($"/api/v1/tracks/{hubId}/data", new { last = 42 });
        seed.EnsureSuccessStatusCode();
        using var mount = await client.PutAsJsonAsync($"{url}/mounts", new TrackMountsRequest([new("quote", hubId)]));
        mount.EnsureSuccessStatusCode();
        using var data = await client.PatchAsJsonAsync($"{url}/data", new { market = new { price = 7 } });
        data.EnsureSuccessStatusCode();
        using var compute = await client.PutAsJsonAsync($"{url}/compute", new TrackComputeRequest(
            """
            export default data => {
                if (data.market.price === 0) throw new Error("Price unavailable");
                return {live: {currentPrice: 42}, rows: [{price: 42}]};
            };
            """));
        compute.EnsureSuccessStatusCode();

        Task<JsonElement> CallAsync(string tool, object args) =>
            KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, tool, JsonSerializer.SerializeToElement(args));

        const string valid = """
            [Computed](perga://val/live/currentPrice?fmt=currency%3AUSD%3A2&sign=always&tone=good)
            [Data](<perga://data/market/price>) <perga://ref/quote/last>
            ![Image](<perga://data/image>)
            `[Inline example](perga://data/inline)`
            ``nested ` <perga://val/inline>``

            ```md
            [Backtick example](perga://val/fenced)
            ```
            ~~~md
            <perga://ref/fenced>
            ~~~
            > ~~~md
            > <perga://ref/quoted>
            > ~~~
            """;
        var columns = new[] { new { key = "price", label = "Price" } };
        var good = await CallAsync(KernelMcpToolNames.ReportCommit, new
        {
            includeDocument = true,
            ops = new object[]
            {
                new { op = "upsert", markdown = valid },
                new { op = "upsert", blockKind = "widget", payload = new { use = "builtin:table", from = "val:rows", columns } }
            }
        });
        Assert.Empty(good.GetProperty("diagnostics").EnumerateArray());
        Assert.Empty((await CallAsync(KernelMcpToolNames.ReportRead, new { })).GetProperty("diagnostics").EnumerateArray());

        var blocks = good.GetProperty("blocks");
        var prose = blocks[0].GetProperty("id").GetString();
        var widget = blocks[1].GetProperty("id").GetString();
        var issue = await CallAsync(KernelMcpToolNames.ReportCommit, new
        {
            ops = new object[]
            {
                new { op = "upsert", id = prose, markdown = valid + """

                    [Old path](perga://val/live.currentPrice?fmt=number)
                    [Missing fact](perga://data/market/missing)
                    <perga://ref/unknown/last>
                    [Invalid query](perga://data/market/price?fmt=number&fmt=percent)
                    [Invalid fragment](perga://ref/quote/last#x)
                    """ },
                new { op = "upsert", id = widget, payload = new { use = "builtin:table", from = "ref:quote/rows", columns } }
            }
        });
        Assert.Equal(2, issue.GetProperty("docRev").GetInt32());
        AssertWarnings(issue);
        AssertWarnings(await CallAsync(KernelMcpToolNames.ReportRead, new { }));
        AssertWarnings(await client.GetFromJsonAsync<JsonElement>($"{url}/report"));

        using var unavailable = await client.PatchAsJsonAsync($"{url}/data", new { market = new { price = 0 } });
        unavailable.EnsureSuccessStatusCode();
        using var missingMount = await client.PutAsJsonAsync($"{url}/mounts", new TrackMountsRequest([new("quote", hubId, "missing")]));
        missingMount.EnsureSuccessStatusCode();
        var refreshed = await client.GetFromJsonAsync<JsonElement>($"{url}/report");
        var refreshedWarnings = refreshed.GetProperty("diagnostics").EnumerateArray().ToArray();
        Assert.Contains(refreshedWarnings, warning => warning.GetProperty("message").GetString()!.Contains("Price unavailable"));
        Assert.Contains(refreshedWarnings, warning => warning.GetProperty("message").GetString()!.Contains("Path 'missing' not found"));

        void AssertWarnings(JsonElement response)
        {
            var warnings = response.GetProperty("diagnostics").EnumerateArray().ToArray();
            Assert.Equal(6, warnings.Length);
            Assert.All(warnings, warning => Assert.Equal("warning", warning.GetProperty("severity").GetString()));
            Assert.Equal(2, warnings.Count(warning => warning.GetProperty("code").GetString() == "invalid_live_value"));
            var unresolved = warnings.Where(warning => warning.GetProperty("code").GetString() == "unresolved_live_value").ToArray();
            Assert.Equal(4, unresolved.Length);
            Assert.Contains(unresolved, warning => warning.GetProperty("blockId").GetString() == prose &&
                warning.GetProperty("message").GetString()!.Contains("perga://val/live/currentPrice?fmt=number", StringComparison.Ordinal));
            Assert.Contains(unresolved, warning => warning.GetProperty("blockId").GetString() == widget &&
                warning.GetProperty("message").GetString()!.Contains("ref:quote/rows", StringComparison.Ordinal));
        }
    }

    [Fact]
    public async Task TemplateLessDataAndComputeAreSharedAcrossHttpAndMcp()
    {
        await using var host = new PergaHostTestCluster();
        var kernel = host.Services.GetRequiredService<IPergaKernel>();
        var (trackId, leadId) = await host.CreateTrackAsync();
        var trackUrl = $"/api/v1/tracks/{trackId}";
        var caller = await kernel.OpenMcpCallerAsync(leadId);
        var code = "export default data => ({total: data.price * data.quantity});";

        using var patch = await host.AuthenticatedClient.PatchAsJsonAsync($"{trackUrl}/data", new { price = 7 });
        Assert.Equal(HttpStatusCode.OK, patch.StatusCode);
        var mcpPatch = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.DataPatch,
            JsonSerializer.SerializeToElement(new { patch = new { quantity = 6 }, expectedDataRev = 1 }));
        Assert.Equal(2, mcpPatch.GetProperty("dataRev").GetInt64());

        using var rejected = await host.AuthenticatedClient.PutAsJsonAsync($"{trackUrl}/compute", new { code = "export default () => [];" });
        Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
        using var set = await host.AuthenticatedClient.PutAsJsonAsync($"{trackUrl}/compute", new { code, expectedComputeRev = 0 });
        Assert.Equal(HttpStatusCode.OK, set.StatusCode);
        var initial = await set.Content.ReadFromJsonAsync<TrackComputeResult>();
        Assert.Equal(42, initial!.Computed!.Value.GetProperty("total").GetInt32());
        var detail = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>(trackUrl);
        var track = detail.GetProperty("track");
        Assert.True(track.GetProperty("hasCompute").GetBoolean());
        Assert.Equal(1, track.GetProperty("computeRev").GetInt64());
        Assert.False(track.TryGetProperty("computeSource", out _));
        Assert.False(detail.TryGetProperty("computeSource", out _));

        var read = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ComputeRead,
            JsonSerializer.SerializeToElement(new { }));
        Assert.Equal(code, read.GetProperty("source").GetString());
        Assert.Equal(1, read.GetProperty("computeRev").GetInt64());
        Assert.Equal(42, read.GetProperty("computed").GetProperty("total").GetInt32());

        var updated = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, caller, KernelMcpToolNames.ComputeSet,
            JsonSerializer.SerializeToElement(new { code = "export const compute = data => ({total: data.price * 2});", expectedComputeRev = 1 }));
        Assert.Equal(2, updated.GetProperty("computeRev").GetInt64());
        var views = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"{trackUrl}/views");
        Assert.Equal(7, views.GetProperty("data").GetProperty("price").GetInt32());
        Assert.Equal(14, views.GetProperty("computed").GetProperty("total").GetInt32());
        Assert.Equal(2, views.GetProperty("computeRev").GetInt64());
        Assert.Equal(2, views.GetProperty("dataRev").GetInt64());
        await kernel.Actors.RemoveAndDisposeAsync(trackId);
        var rehydrated = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"{trackUrl}/views");
        Assert.Equal(14, rehydrated.GetProperty("computed").GetProperty("total").GetInt32());
        Assert.Equal(2, rehydrated.GetProperty("computeRev").GetInt64());

        using var clear = await host.AuthenticatedClient.DeleteAsync($"{trackUrl}/compute");
        Assert.Equal(HttpStatusCode.OK, clear.StatusCode);
        Assert.False((await clear.Content.ReadFromJsonAsync<TrackComputeResult>())!.HasCompute);
        views = await host.AuthenticatedClient.GetFromJsonAsync<JsonElement>($"{trackUrl}/views");
        Assert.Equal(3, views.GetProperty("computeRev").GetInt64());
        Assert.Equal(JsonValueKind.Null, views.GetProperty("computed").ValueKind);
    }
}
