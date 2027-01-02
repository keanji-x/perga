using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Perga.Host.IntegrationTests.Fixtures;
using Perga.Kernel;
using Perga.Kernel.Mcp;
using Perga.Kernel.Ports;

namespace Perga.Host.IntegrationTests;

public sealed class ReportPinnedTests
{
    [Fact]
    public async Task McpPinUpdatesReportAndSnapshotAcrossHostRestart()
    {
        var directory = Directory.CreateTempSubdirectory("perga-report-pinned-");
        try
        {
            string url;
            await using (var host = new PergaHostTestCluster(explicitDataDir: directory.FullName))
            {
                var kernel = host.Services.GetRequiredService<IPergaKernel>();
                var area = await kernel.CreateAreaAsync(new("Pins", DefaultCwd: host.DataDir));
                var created = await kernel.CreateTrackAsync(new(area.Id));
                var lead = await kernel.OpenMcpCallerAsync(created.Track.LeadSessionId!);
                url = $"/api/v1/tracks/{created.Track.Id}";

                var receipt = await KernelMcpDispatcher.ExecuteGuardedAsync(kernel, lead, KernelMcpToolNames.ReportPin,
                    JsonSerializer.SerializeToElement(new { content = "\r\n简报\r", expectedPinnedRev = 0 }));
                AssertPinned(receipt);
                Assert.Equal(6, receipt.GetProperty("byteCount").GetInt32());
                Assert.Equal(4096, receipt.GetProperty("maxBytes").GetInt32());

                var stale = await Assert.ThrowsAsync<KernelException>(() =>
                    KernelMcpDispatcher.ExecuteGuardedAsync(kernel, lead, KernelMcpToolNames.ReportPin,
                        JsonSerializer.SerializeToElement(new { content = "", expectedPinnedRev = 0 })));
                Assert.Equal(KernelErrorCode.Conflict, stale.Code);

                await AssertReadsAsync(host.AuthenticatedClient, url);
                var today = host.Services.GetRequiredService<ITodayReadStore>();
                Assert.DoesNotContain(await today.ListDailyReportRevisionsAsync(0, long.MaxValue, long.MaxValue, default),
                    revision => revision.TrackId == created.Track.Id);
            }

            await using var reopened = new PergaHostTestCluster(explicitDataDir: directory.FullName);
            await AssertReadsAsync(reopened.AuthenticatedClient, url);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static async Task AssertReadsAsync(HttpClient client, string url)
    {
        AssertPinned(await client.GetFromJsonAsync<JsonElement>($"{url}/report"));
        AssertPinned((await client.GetFromJsonAsync<JsonElement>(url)).GetProperty("report"));
    }

    private static void AssertPinned(JsonElement report)
    {
        Assert.Equal("简报", report.GetProperty("pinnedMarkdown").GetString());
        Assert.Equal(1, report.GetProperty("pinnedRev").GetInt32());
    }
}
