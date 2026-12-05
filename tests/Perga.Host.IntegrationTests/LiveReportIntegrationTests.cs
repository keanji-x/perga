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
